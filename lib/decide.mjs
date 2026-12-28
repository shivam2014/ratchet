// @ts-check
import { APPROVABLE_RULES, classifyBash } from "./classify.mjs";
import { delegateDecision } from "./delegate.mjs";
import { callerRole, ownerOf, refuse, segmentDetail, sessionKey, shellWord } from "./denial.mjs";
import { matchesAny, matchesAnyCaseInsensitive } from "./glob.mjs";
import { appendJsonl, readJson, readJsonl, stateDir } from "./fsx.mjs";
import { checksPath, contractSessions, detectChecks, eventsPath, isSessionBound, liveRuns, loadConfig, loadRunForSession, normaliseTarget } from "./contract.mjs";
import { headCommit, trackedChanges } from "./clean.mjs";
import { isScratchPath, taskScopeViolations } from "./scope-audit.mjs";
import { isUserRoot } from "./roots.mjs";
import { buildProfile, detectSandbox, isControlPlaneCommand, wrapCommand } from "./sandbox.mjs";
import { pathIsInside, tempRoots } from "./platform.mjs";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

// Kept as a named export of this module: callers could import it here before
// the denial helpers moved to their own module.
export { callerRole };
// Scratch-path classification lives in scope-audit so the audit can share it
// without importing the guard. Re-exported here for existing callers.
export { isScratchPath };

const READ_TOOLS = new Set(["read", "grep", "glob", "list", "search", "webfetch", "websearch", "fetch", "ls"]);
const WRITE_TOOLS = new Set(["write", "edit", "multiedit", "patch", "apply_patch", "notebookedit", "str_replace"]);
const BASH_TOOLS = new Set(["bash", "shell", "exec", "run"]);

function realNearest(p) {
  let cur = p;
  for (;;) {
    try {
      return fs.realpathSync.native(cur);
    } catch {
      const parent = path.dirname(cur);
      if (parent === cur) return null;
      cur = parent;
    }
  }
}

/**
 * A path outside the repo that resolves inside a temp directory. Symlinks are
 * followed. The guard's probe exemption is deliberately narrower than the
 * sandbox write roots: `/var/tmp` has always been outside a contract's scope,
 * so a sibling scratch directory there cannot widen a `**` contract.
 */
const PROBE_TEMP_EXCLUDE = ["/var/tmp", "/private/var/tmp"];

function isTempPath(abs) {
  const real = realNearest(abs);
  if (!real) return false;
  return tempRoots({ exclude: PROBE_TEMP_EXCLUDE }).some((root) => pathIsInside(root, real));
}

// Files that control the guard itself. Gate artifacts (for example
// .ratchet/plan.md) stay writable; these do not.
const GUARD_STATE = [
  ".ratchet",
  ".ratchet/",
  ".ratchet/current",
  ".ratchet/disabled.json",
  ".ratchet/config.json",
  ".ratchet/install.json",
  ".ratchet/rules.tsv",
  ".ratchet/runs/**",
];

/** The top-level directory glob that admits a repo-relative path. */
function scopeGlobFor(p) {
  const text = String(p ?? "").replaceAll("\\", "/").replace(/^\.\//, "");
  if (!text || path.isAbsolute(text)) return null;
  const [head, ...rest] = text.split("/").filter(Boolean);
  if (!head) return null;
  return rest.length ? `${head}/**` : head;
}

/**
 * The globs a new contract needs for one path. A root-level name is ambiguous
 * (a file or a directory), so the fix offers both forms; a deeper path is its
 * top-level tree, which is what `task start --scope "lib/**"` reads as.
 */
function startGlobsFor(p) {
  const glob = scopeGlobFor(p);
  if (!glob) return [];
  return glob.includes("/") ? [glob] : [glob, `${glob}/**`];
}

/** The verify flag that makes `task start` pass in this checkout. */
function verifyFlagFor(root) {
  if (!root) return "";
  const config = loadConfig(root);
  if (config?.checks?.length || detectChecks(root).length) return "";
  return " --attest";
}

/** A copy-paste `task start` with an explicit, already-derived scope list. */
function startCommandForScopes(goal, globs = [], { force = false, root = null, user = false } = {}) {
  const unique = [...new Set(globs.filter(Boolean))];
  const scopes = (unique.length > 4 ? ["**"] : unique.length ? unique : ["**"])
    .map((glob) => `--scope ${shellWord(glob)}`)
    .join(" ");
  return `ratchet task start${force ? " --force" : ""}${user ? " --user" : ""}${verifyFlagFor(root)} --role coder --goal ${shellWord(goal)} ${scopes}`;
}

/** A copy-paste `task start` that covers every refused repo path. */
function startCommand(goal, paths = [], opts = {}) {
  return startCommandForScopes(goal, paths.flatMap(startGlobsFor), opts);
}

/** A start in an uninitialised checkout needs `ratchet init` first. */
function startPrefix(root) {
  return fs.existsSync(path.join(root, ".ratchet", "config.json")) ? "" : "ratchet init && ";
}

/** The approval command for an approvable hard rule, with the command as reason. */
function approveCommand(cls, command) {
  const subject = cls.segment ?? command;
  return `ratchet approve --rule ${cls.hardRule} --reason ${shellWord(`human approved ${cls.hardRule}: ${subject}`)}`;
}

/**
 * A hard rule has no in-task waiver unless a human approves it on the record.
 * When the rule is not approvable, the fix says so and names the exact command
 * a human has to change instead of inventing a route around the guard.
 */
function hardRuleFix(cls, command) {
  if (APPROVABLE_RULES.has(cls.hardRule)) return approveCommand(cls, command);
  const subject = cls.segment ?? command;
  return `none in this task; a human must change ${shellWord(subject)} so it no longer triggers ${cls.reason}`;
}

export function toolKind(tool) {
  const name = String(tool || "").toLowerCase();
  if (READ_TOOLS.has(name)) return "read";
  if (WRITE_TOOLS.has(name)) return "write";
  if (BASH_TOOLS.has(name)) return "bash";
  return "other";
}

// Harnesses whose pre-tool hook can rewrite the tool input. The OpenCode
// adapters can: `execute.before` may mutate `event.input`, and the v2 runtime
// runs the tool with the input the hook returned. Every other adapter today
// can only allow or deny, so the sandbox stays advisory metadata there.
const REWRITE_HARNESSES = new Set(["opencode"]);

/**
 * The optional kernel fence for one bash event. Null means the feature is off.
 * This never changes a decision on its own: the caller merges `sandbox` into an
 * allow, or replaces the allow with a deny when the config says the fence is
 * required and cannot be applied.
 */
function sandboxFor(root, contract, event, options) {
  if (toolKind(event.tool) !== "bash") return null;
  const config = loadConfig(root);
  const cfg = config?.sandbox;
  if (!cfg?.enabled) return null;

  const command = String(event.input?.command ?? "");
  if (!command.trim()) return null;
  const deny = (fix, detail) => {
    const refusal = refuse({
      subject: command,
      rule: "sandbox",
      trigger: "command",
      contract,
      sessionId: event.session_id,
      fix,
      detail,
    });
    return { deny: refusal.reason, fix: refusal.fix };
  };
  const backend =
    process.platform === "win32" ? "bwrap in WSL2" : process.platform === "darwin" ? "sandbox-exec" : "bwrap";

  const required = cfg.required === true;
  const harness = String(event.harness ?? "").toLowerCase();
  const rewritable = REWRITE_HARNESSES.has(harness);
  const detected =
    typeof options.sandboxDetect === "function"
      ? options.sandboxDetect()
      : options.sandboxDetect ?? detectSandbox();
  const base = {
    enabled: true,
    required,
    available: Boolean(detected.backend),
    backend: detected.backend ?? null,
    reason: detected.reason,
  };

  // The ratchet control plane (`check`, `done`, `amend`, `abandon`) writes
  // `.ratchet` evidence the fence deliberately excludes, so a bare control
  // command runs unfenced. `sandbox` is exempt because the CLI applies the
  // fence to its own child. A compound command still gets the fence. This is
  // also true when the fence is required but unavailable: otherwise the task
  // could never record its evidence or finish.
  if (isControlPlaneCommand(command)) {
    return { ...base, enforced: false, reason: "ratchet control-plane command runs outside the fence" };
  }

  if (!detected.backend) {
    return {
      ...base,
      enforced: false,
      ...(required
        ? deny(
            `install ${backend}, or set sandbox.required false in .ratchet/config.json`,
            `Sandbox required but unavailable: ${detected.reason}. ` +
              "Install the backend, or set sandbox.required false to run with advisory checks only.",
          )
        : {}),
    };
  }

  const profile = detected.backend === "wsl-bwrap" ? null : buildProfile(root, contract);

  if (!rewritable) {
    let advisory = null;
    try {
      advisory = wrapCommand(command, { ...detected, root, contract, profile, enforce: false });
    } catch {
      advisory = null;
    }
    return {
      ...base,
      enforced: false,
      profile,
      command: advisory?.command ?? null,
      ...(advisory?.argv ? { argv: advisory.argv } : {}),
      reason: `harness ${harness || "unknown"} cannot rewrite tool input; the profile is advisory metadata`,
      ...(required
        ? deny(
            `run this bash call from a harness whose hook can rewrite tool input (OpenCode), or set sandbox.required false in .ratchet/config.json`,
            `Sandbox required but harness ${harness || "unknown"} cannot rewrite a bash command. ` +
              "Use a harness whose hook can, or set sandbox.required false.",
          )
        : {}),
    };
  }

  try {
    const wrapped = wrapCommand(command, { ...detected, root, contract, profile });
    return {
      ...base,
      enforced: true,
      profile: wrapped.profile,
      command: wrapped.command,
      argv: wrapped.argv,
      cwd: event.input?.workdir || event.cwd || root,
    };
  } catch (error) {
    return {
      ...base,
      enforced: false,
      reason: error.message,
      ...(required
        ? deny(
            `set sandbox.required false in .ratchet/config.json, or fix the contract scope [${(contract.scope ?? []).join(", ")}]`,
            `Sandbox required but the profile could not be built: ${error.message}`,
          )
        : {}),
    };
  }
}

function patchTargets(text) {
  const out = [];
  for (const line of String(text || "").split("\n")) {
    let m = line.match(/^\*\*\* (?:Update|Add|Delete) File:\s*(.+)$/);
    if (m) out.push(m[1].trim());
    m = line.match(/^\*\*\* Move to:\s*(.+)$/);
    if (m) out.push(m[1].trim());
    m = line.match(/^diff --git a\/(.+?) b\/(.+)$/);
    if (m) out.push(m[2].trim());
  }
  return out;
}

export function writeTargets(event) {
  const input = event.input ?? {};
  const out = [];
  for (const key of ["path", "filePath", "file_path", "file", "target"]) {
    if (typeof input[key] === "string" && input[key]) out.push(input[key]);
  }
  if (Array.isArray(input.files)) {
    for (const f of input.files) if (typeof f === "string") out.push(f);
  }
  if (typeof input.patch === "string") out.push(...patchTargets(input.patch));
  return out;
}

export function loadState(root, id) {
  const files = new Set();
  // Paths the guard actually named, from any allowed write, including bash.
  // `files` is the budget set (explicit tools only); `observed` is attribution.
  const observed = new Set();
  let writes = 0;
  for (const e of readJsonl(eventsPath(root, id))) {
    if (e.decision !== "allow" || e.op !== "write") continue;
    const paths = e.paths ?? [];
    const meaningful = paths.filter((p) => !isScratchPath(p));
    // Scratch-only writes are not task writes. A bash mutation with no resolved
    // path (`git add -A`, `npm install`) is still a write; it just has no files.
    if (paths.length && !meaningful.length) continue;
    writes += 1;
    const bash = BASH_TOOLS.has(String(e.tool).toLowerCase());
    // Index-only git commands do not write file content; counting their
    // operands would let `git add` launder an edit the guard never saw.
    const indexOnly = bash && /^\s*git\s+(?:add|commit|stash|update-index)\b/.test(String(e.command ?? ""));
    if (!indexOnly) {
      for (const p of meaningful) if (!path.isAbsolute(p)) observed.add(p);
    }
    // Bash paths stay out of the file budget: they are inferred from shell
    // text and `git add`/`rm` churn would charge files that never changed.
    if (bash) continue;
    for (const p of meaningful) files.add(p);
  }
  return { files, writes, observed };
}

/**
 * A forced start may only replace a contract the caller owns: the same lead
 * session, or the manual contract when the caller is the CLI (no session).
 * A worker alias does not own the lead's contract, so it cannot force over it.
 */
function ownsRun(contract, sessionId) {
  const id = sessionId === undefined || sessionId === null ? "" : String(sessionId).trim();
  if (!id) return !String(contract.session_id ?? "").trim();
  return String(contract.session_id ?? "") === id;
}

function forcedStartAllowed(root, sessionId) {
  return liveRuns(root).every((contract) => ownsRun(contract, sessionId));
}

/** When the contract last wrote a file, or null when it has not written yet. */
function lastWriteAt(root, contract) {
  if (!contract?.id) return null;
  const events = readJsonl(eventsPath(root, contract.id));
  for (let i = events.length - 1; i >= 0; i -= 1) {
    if (events[i].op === "write") return events[i].ts ?? null;
  }
  return null;
}

/**
 * A forced start may only replace contracts the caller owns. When it cannot,
 * the refusal names the blocker, its root, its owner, and the one command that
 * closes it. A session caller also gets the bind command: joining the lead is
 * often the right move, and it is not a force at all.
 */
function forcedStartDenial(root, sessionId) {
  const blockers = liveRuns(root).filter((contract) => !ownsRun(contract, sessionId));
  if (!blockers.length) return null;
  const first = blockers[0];
  const id = sessionKey(sessionId);
  const detail = [
    `--force would abandon contract ${first.id}, which this caller does not own.`,
    `root:     ${first.root ?? root}`,
    `goal:     ${first.goal}`,
    `owner:    ${ownerOf(first)}`,
    `close it: ratchet abandon --run ${first.id} --reason "..."`,
  ];
  if (id) detail.push(`join it:  ratchet task bind --session ${id} --run ${first.id}`);
  if (blockers.length > 1) {
    detail.push(
      `(${blockers.length - 1} more live contract(s) also block --force: ${blockers
        .slice(1)
        .map((contract) => contract.id)
        .join(", ")})`,
    );
  }
  const fix = id
    ? `ratchet task bind --session ${id} --run ${first.id}`
    : `ratchet abandon --run ${first.id} --reason ${shellWord(`replace ${first.id} for ${first.goal}`)}`;
  return refuse({
    subject: "ratchet task start --force",
    rule: "forced start ownership",
    trigger: "command",
    contract: first,
    sessionId,
    fix,
    detail,
  });
}

/**
 * The shape of a parallel T3 delegation: the lead owns a session contract and a
 * delegate writes before anyone ran `task bind`. The generic "no contract"
 * denial wastes the error; name the lead and the one command that fixes it.
 */
function unboundWorker(root, sessionId) {
  const id = sessionId === undefined || sessionId === null ? "" : String(sessionId).trim();
  if (!id) return null;
  const live = liveRuns(root).filter(isSessionBound);
  if (!live.length) return null;
  const first = live[0];
  return {
    id,
    contract: first,
    lead: contractSessions(first)[0] ?? "<lead>",
    count: live.length,
  };
}

function unboundWorkerHint(worker, root) {
  const first = worker.contract;
  return [
    `No active task contract for session ${worker.id}.`,
    `${first.id} is live here, lead ${worker.lead}, scope [${(first.scope ?? []).join(", ")}].`,
    `Join it: ratchet task bind --session ${worker.id} --run ${first.id}`,
    ...(worker.count > 1 ? [`${worker.count} session contracts are live; pick one with --run <id>.`] : []),
    `A contract is scoped to its own worktree (${first.root ?? root}).`,
  ].join("\n");
}

/**
 * The idle denial. It names the root, because "outside scope" for another
 * directory's contract used to be indistinguishable from "no contract here".
 * A repo with no state of its own gets the one command that arms it. The
 * examples use this repo's own layout so they can be copied as-is.
 */
function idleReason(root, worker) {
  if (worker) return unboundWorkerHint(worker, root);
  const initialized = fs.existsSync(path.join(root, ".ratchet", "config.json"));
  return [
    `No active task contract in ${root}. Reads and temp-file writes are allowed.`,
    ...(initialized ? [] : ["This checkout has no .ratchet/config.json yet. Run: ratchet init"]),
    'Code task: ratchet task start --role coder --goal "..." --scope "lib/**".',
    'Research: ratchet task start --read-only --role researcher --goal "...".',
    "For inline code, write a probe script under the temp folder and run it.",
  ].join("\n");
}

/**
 * `git push` is a deploy: no file changes, a remote mutation. A deploy role is
 * the explicit permission. A code contract may push when its own audit is clean
 * and the last check passed, so one contract can ship the work it certified.
 */
function deployDecision(root, contract, sessionId, command = "git push") {
  const deny = (fix, detail) =>
    refuse({
      subject: "git push",
      rule: "deploy",
      trigger: "command",
      triggerText: command,
      contract,
      sessionId,
      fix,
      detail,
      op: "deploy",
      runId: contract.id,
    });
  const dirty = trackedChanges(root);
  if (dirty === null) {
    return deny(`run this deploy from a git checkout; ${root} is not one`, "deploy refused: this root is not a git checkout.");
  }
  if (dirty.length) {
    const shown = dirty.slice(0, 3).join(", ");
    const lead =
      contract.role === "deploy"
        ? "a deploy pushes commits, not a working tree."
        : "commit them, then run: ratchet check";
    const fix =
      contract.role === "deploy"
        ? `commit or revert ${shown}, then retry the push`
        : `commit ${dirty.length === 1 ? shown : `${dirty.length} paths (${shown})`}, then run ratchet check`;
    return deny(fix, [
      `push refused: ${dirty.length} tracked path(s) are modified; ${lead}`,
      ...dirty.slice(0, 10).map((p) => p),
      contract.role === "deploy" ? "Commit or revert them, then retry." : "Then retry the push.",
    ]);
  }

  if (contract.role === "deploy") {
    return { allow: true, reason: "deploy: clean tree", paths: [], op: "deploy", runId: contract.id };
  }

  const outside = taskScopeViolations(root, contract);
  if (outside.length) {
    const first = outside[0];
    const glob = scopeGlobFor(first) ?? "**";
    return deny(`ratchet task rescope --add ${shellWord(glob)} --reason ${shellWord(`push ${first}`)}`, [
      `push refused: ${outside.length} changed path(s) are outside scope [${(contract.scope ?? []).join(", ")}]:`,
      ...outside.slice(0, 10).map((p) => p),
      "Finish them inside this contract, or commit and start a deploy contract.",
    ]);
  }
  const checks = readJson(checksPath(root, contract.id), null);
  if (!checks) {
    return deny("run ratchet check", `push refused: ${contract.id} has no check evidence. Run: ratchet check`);
  }
  if (!checks.ok) {
    return deny(
      `fix the check that failed at ${checks.ranAt}, then run ratchet check`,
      `push refused: the last check failed (${checks.ranAt}). Fix it, then run: ratchet check`,
    );
  }
  const head = headCommit(root);
  if (!head) {
    return deny(`run this deploy from a git checkout with a commit; ${root} has no HEAD`, "push refused: this root is not a git checkout.");
  }
  if (!checks.head) {
    return deny(
      `run ratchet check on HEAD ${head.slice(0, 12)}`,
      `push refused: ${contract.id} has check evidence from before HEAD tracking. Run: ratchet check`,
    );
  }
  if (checks.head !== head) {
    return deny(`run ratchet check on HEAD ${head.slice(0, 12)}; the pushed commit was never checked`, [
      `push refused: the last check ran on ${checks.head.slice(0, 12)}, HEAD is ${head.slice(0, 12)}.`,
      "The pushed commit was never checked. Run: ratchet check",
      "or start a deploy contract for a commit verified elsewhere.",
    ]);
  }
  return {
    allow: true,
    reason: `deploy: scope clean, checks passed ${checks.ranAt}`,
    paths: [],
    op: "deploy",
    runId: contract.id,
  };
}

export function decide(root, event, options = {}) {
  const contract = loadRunForSession(root, event.session_id);
  // A delegate brief is not a tool call: it has no paths and no kind. The
  // harness asks before the child session exists, so the policy can only be
  // about the brief the child would receive.
  if (event.type === "delegate.before") return delegateDecision(contract, event);
  const kind = toolKind(event.tool);
  const cwd = event.input?.workdir || event.cwd || root;
  const addSandbox = (result) => {
    if (!contract || !result.allow) return result;
    const sandbox = sandboxFor(root, contract, event, options);
    if (!sandbox) return result;
    if (sandbox.deny) {
      return {
        allow: false,
        reason: sandbox.deny,
        fix: sandbox.fix,
        paths: result.paths ?? [],
        op: "write",
        runId: contract.id,
        rule: "sandbox",
        trigger: "command",
        caller: callerRole(contract, event.session_id),
        sandbox,
      };
    }
    return { ...result, sandbox };
  };
  const tempOnly = (paths) => {
    if (!paths.length) return false;
    const resolved = paths.map((p) => normaliseTarget(root, cwd, p)).filter(Boolean);
    return resolved.length === paths.length && resolved.every((p) => path.isAbsolute(p) && isTempPath(p));
  };

  // Reads never mutate, so they are allowed even with no contract.
  if (kind === "read" || kind === "other") {
    return { allow: true, reason: null, paths: [], op: "read", runId: contract?.id ?? null };
  }

  if (!contract) {
    // Writes to temp are probes, not repo edits: allow them even while idle.
    if (kind === "write" && tempOnly(writeTargets(event))) {
      return { allow: true, reason: "temp file outside the repo", paths: [], op: "write", runId: null };
    }
    let idleSubject = null;
    let idleTrigger = "none";
    let idleTriggerText = null;
    let idleClass = null;
    if (kind === "write") {
      idleSubject = writeTargets(event)[0] ?? "write tool";
      idleTrigger = idleSubject === "write tool" ? "no contract" : "path";
    }
    // Bash can be a read. Classify it before refusing, otherwise an idle repo
    // blocks `git status`, `grep`, and `ls` along with real mutations.
    if (kind === "bash") {
      const command = String(event.input?.command ?? "");
      const cls = classifyBash(command);
      idleClass = cls;
      idleSubject = cls.paths[0] ?? cls.segment ?? command;
      idleTrigger = "command";
      idleTriggerText = command;
      // A forced start is a lifecycle operation, not a guard-state edit. It is
      // allowed only when the caller owns every live contract it would replace.
      if (cls.hardRule === "forced-start") {
        const denial = forcedStartDenial(root, event.session_id);
        if (denial) return { ...denial, runId: null };
        return { allow: true, reason: "forced start: the caller owns the live contract", paths: [], op: "write", runId: null };
      }
      // The gate's own bootstrap: a repo cannot leave the idle state unless
      // this runs. Everything else, including `ratchet disable`, stays denied.
      if (/(?:^|[\s;&|()])ratchet\s+(?:task\s+start|init)\b/.test(command)) {
        return { allow: true, reason: "contract bootstrap", paths: [], op: "write", runId: null };
      }
      if (cls.hardDeny) {
        const approvable = APPROVABLE_RULES.has(cls.hardRule);
        return refuse({
          subject: cls.segment ?? command,
          rule: `hard rule: ${cls.reason} (${cls.hardRule})`,
          trigger: "command",
          triggerText: command,
          sessionId: event.session_id,
          fix: approvable
            ? `${startPrefix(root)}${startCommand(`approve ${cls.hardRule} for ${cls.segment ?? command}`, [], { root })}`
            : hardRuleFix(cls, command),
          detail: [
            `Blocked by hard rule: ${cls.reason}.`,
            ...(approvable ? [`After the contract exists, approve on the record: ${approveCommand(cls, command)}`] : []),
            segmentDetail(cls),
          ],
          runId: null,
        });
      }
      if (cls.deploy) {
        return refuse({
          subject: "git push",
          rule: "deploy",
          trigger: "command",
          triggerText: command,
          sessionId: event.session_id,
          fix: `${startPrefix(root)}ratchet task start --role deploy --goal ${shellWord("ship the branch")} --verify ${shellWord("gh run watch")}`,
          detail: [
            "git push is a deploy operation, so it needs a contract even though it writes no files.",
            'ratchet task start --role deploy --goal "ship the branch" --verify "gh run watch"',
            "A code contract may also push once its last check passed and every changed path is in scope.",
          ],
          op: "deploy",
          runId: null,
        });
      }
      if (!cls.write) {
        return {
          allow: true,
          reason: cls.notes.join("; ") || null,
          paths: [],
          op: "read",
          runId: null,
          unresolved: Boolean(cls.unresolved),
        };
      }
      if (tempOnly(cls.paths)) {
        return { allow: true, reason: "temp file outside the repo", paths: [], op: "write", runId: null };
      }
    }
    const worker = unboundWorker(root, event.session_id);
    const idleTargets = kind === "bash" ? idleClass?.paths ?? [] : writeTargets(event);
    const resolved = idleTargets.map((p) => normaliseTarget(root, cwd, p)).filter(Boolean);
    const outside = resolved.find((p) => path.isAbsolute(p) && !isTempPath(p));
    let fix;
    if (worker) {
      fix = `ratchet task bind --session ${worker.id} --run ${worker.contract.id}`;
    } else if (kind === "write" && !idleTargets.length) {
      fix = "pass the path in the tool call: path, filePath, file_path, file, or target";
    } else if (kind === "bash" && idleClass?.inline) {
      fix = `write the code to ${path.join(os.tmpdir(), "ratchet-probe")} and run that file`;
    } else if (outside) {
      fix = `keep the write inside ${root} or the temp folder; ${outside} is outside both`;
    } else {
      fix = `${startPrefix(root)}${startCommand(idleSubject ? `unblock ${idleSubject}` : "start this task", resolved, { root })}`;
    }
    return refuse({
      subject: idleSubject ?? "no contract",
      rule: "contract required",
      trigger: idleTrigger,
      triggerText: idleTriggerText,
      sessionId: event.session_id,
      fix,
      detail: [idleReason(root, worker)],
      runId: null,
    });
  }

  const rawPaths = [];
  let write = kind === "write";
  let inline = false;
  let unresolved = false;
  let note = null;
  let bashClass = null;

  if (kind === "bash") {
    const cls = classifyBash(event.input?.command);
    bashClass = cls;
    unresolved = Boolean(cls.unresolved);
    if (cls.hardRule === "forced-start") {
      const denial = forcedStartDenial(root, event.session_id);
      if (denial) return { ...denial, runId: contract.id };
      note = [note, "forced start: the caller owns the live contract"].filter(Boolean).join("; ");
    } else if (cls.hardDeny) {
      const approval = (contract.approvals ?? []).find((entry) => entry.rule === cls.hardRule);
      if (!approval) {
        const command = String(event.input?.command ?? "");
        const hint = APPROVABLE_RULES.has(cls.hardRule)
          ? `If a human approved it for this task, run: ${approveCommand(cls, command)}`
          : null;
        return refuse({
          subject: cls.segment ?? command,
          rule: `hard rule: ${cls.reason} (${cls.hardRule})`,
          trigger: "command",
          triggerText: command,
          contract,
          sessionId: event.session_id,
          fix: hardRuleFix(cls, command),
          detail: [`Blocked by hard rule: ${cls.reason}.`, hint, segmentDetail(cls)],
          runId: contract.id,
        });
      }
      note = [note, `approved hard rule: ${cls.hardRule} (${approval.reason})`].filter(Boolean).join("; ");
    }
    if (cls.deploy) {
      return deployDecision(root, contract, event.session_id, String(event.input?.command ?? "git push"));
    }
    write = cls.write;
    inline = Boolean(cls.inline);
    rawPaths.push(...cls.paths);
    if (cls.notes.length) note = cls.notes.join("; ");
  } else {
    rawPaths.push(...writeTargets(event));
  }

  if (!write) {
    return addSandbox({ allow: true, reason: note, paths: [], op: "read", runId: contract.id, unresolved });
  }

  // An interpreter payload that names paths is still unparseable: a redirect in
  // a heredoc can name one in-scope file while the rest of the body writes
  // anywhere. Treat inline code as unresolved even when a path was scraped out.
  if (kind === "bash" && inline) {
    const inlinePaths = [...new Set(rawPaths.map((p) => normaliseTarget(root, cwd, p)).filter(Boolean))];
    const command = String(event.input?.command ?? "");
    return refuse({
      subject: inlinePaths[0] ?? command,
      rule: "inline code",
      trigger: inlinePaths.length ? "path" : "command",
      contract,
      sessionId: event.session_id,
      fix: `write the inline code to ${path.join(os.tmpdir(), "ratchet-probe")} and run that file`,
      detail: [
        "Inline interpreter code cannot be checked against the scope.",
        "Write a probe script under the temp folder and run it, or put the code in a file inside the scope for task code.",
      ],
      runId: contract.id,
    });
  }

  // A read-only contract means no mutation, however the mutation is expressed:
  // a write tool, a redirect, `rm`, or an unresolved package install.
  if (contract.readOnly) {
    const readOnlyPaths = [...new Set(rawPaths.map((p) => normaliseTarget(root, cwd, p)).filter(Boolean))];
    const command = String(event.input?.command ?? "");
    return refuse({
      subject: readOnlyPaths[0] ?? command,
      rule: "read-only contract",
      trigger: readOnlyPaths.length ? "path" : "command",
      contract,
      sessionId: event.session_id,
      fix: startCommand(`unblock ${readOnlyPaths[0] ?? command}`, readOnlyPaths, {
        force: ownsRun(contract, event.session_id),
        root,
      }),
      detail: `Contract ${contract.id} is read-only for role ${contract.role}.`,
      runId: contract.id,
    });
  }

  const paths = [...new Set(rawPaths.map((p) => normaliseTarget(root, cwd, p)).filter(Boolean))];
  if (!paths.length) {
    if (kind === "write") {
      return refuse({
        subject: "write tool",
        rule: "unresolved target",
        trigger: "none",
        contract,
        sessionId: event.session_id,
        fix: "pass the path in the tool call: path, filePath, file_path, file, or target",
        detail: "Cannot resolve a write target. The tool event must include a path.",
        runId: contract.id,
      });
    }
    // Bash is coarser: a mutation we cannot locate (npm install, tar, …) is
    // allowed but recorded as unresolved so the audit trail shows the gap.
    return addSandbox({
      allow: true,
      reason: note ? `unresolved target (${note})` : "unresolved target",
      paths: [],
      op: "write",
      runId: contract.id,
      unresolved: true,
    });
  }

  const deny = contract.deny ?? [];

  // A contract is repo-relative. Paths outside root are refused, except temp
  // files: headless browsers, data probes, and test harnesses legitimately work
  // in /tmp. Symlinks are resolved first, so /tmp/link -> ~/.ssh stays refused.
  const repoPaths = [];
  const tempPaths = [];
  for (const p of paths) {
    if (!path.isAbsolute(p)) {
      repoPaths.push(p);
      continue;
    }
    if (isTempPath(p)) {
      tempPaths.push(p);
      continue;
    }
    return refuse({
      subject: p,
      rule: "repository boundary",
      trigger: "path",
      contract,
      sessionId: event.session_id,
      fix: `keep the write inside ${root} or the temp folder; ${p} is outside both`,
      detail: [
        `${p} is outside scope: a contract cannot write outside the repository.`,
        "Only the repository root and the temp folder are writable.",
        segmentDetail(bashClass, [p, ...rawPaths]),
      ],
      paths,
      runId: contract.id,
    });
  }
  if (tempPaths.length) note = [note, "temp file outside the repo"].filter(Boolean).join("; ");

  // Guard state is not task state. A task that can rewrite the kill switch,
  // the active pointer, or its own contract has no contract at all.
  for (const p of repoPaths) {
    if (matchesAnyCaseInsensitive(p, GUARD_STATE)) {
      return refuse({
        subject: p,
        rule: "guard state",
        trigger: "path",
        contract,
        sessionId: event.session_id,
        fix: `none in this task; a human or the ratchet CLI must change ${p}`,
        detail: [`${p} is guard state and cannot be written by a task.`, segmentDetail(bashClass, [p, ...rawPaths])],
        paths,
        runId: contract.id,
      });
    }
  }

  for (const p of repoPaths) {
    if (matchesAnyCaseInsensitive(p, deny)) {
      const deniedBy = deny.find((glob) => matchesAnyCaseInsensitive(p, [glob])) ?? deny[0];
      return refuse({
        subject: p,
        rule: "contract deny",
        trigger: "path",
        contract,
        sessionId: event.session_id,
        fix: `choose a path the contract allows; ${shellWord(deniedBy)} stays denied by ${contract.id} and rescope cannot widen a deny`,
        detail: [`${p} is denied by the contract.`, segmentDetail(bashClass, [p, ...rawPaths])],
        paths,
        runId: contract.id,
      });
    }
  }

  const scope = contract.scope ?? [];
  if (!scope.length) {
    const target = repoPaths[0] ?? paths[0];
    const glob = scopeGlobFor(target) ?? "**";
    return refuse({
      subject: target,
      rule: "no write scope",
      trigger: "path",
      contract,
      sessionId: event.session_id,
      fix: ownsRun(contract, event.session_id)
        ? `ratchet task rescope --add ${shellWord(glob)} --reason ${shellWord(`scope for ${target}`)}`
        : `none in this task; ${ownerOf(contract)} must rescope ${contract.id} with --add ${shellWord(glob)}`,
      detail: "Contract has no write scope. Start a task with --scope or use --read-only.",
      paths,
      runId: contract.id,
    });
  }

  // A user root is shared: the scope fences this task, it does not whitelist
  // the home. Paths outside it belong to another task, or to no task. A repo
  // contract keeps the strict rule: outside scope is denied.
  const userRoot = contract.userRoot === true || isUserRoot(root);
  const inScope = repoPaths.filter((p) => matchesAny(p, scope));
  const outsideScope = repoPaths.filter((p) => !matchesAny(p, scope));
  if (userRoot && outsideScope.length) {
    if (inScope.length) {
      const outside = outsideScope[0];
      const owner = ownsRun(contract, event.session_id);
      const added = outsideScope.flatMap(startGlobsFor);
      return refuse({
        subject: outside,
        rule: "user-root scope",
        trigger: kind === "bash" ? "command" : "path",
        triggerText: kind === "bash" ? String(event.input?.command ?? "") : null,
        contract,
        sessionId: event.session_id,
        fix: startCommandForScopes(`unblock ${outside}`, [...scope, ...added], { force: owner, root, user: true }),
        detail: [
          `mixed write: ${inScope.length} path(s) inside scope and ${outsideScope.length} outside.`,
          `Outside this user contract's scope: ${outsideScope.join(", ")}.`,
          owner
            ? `Or widen this contract: ratchet task rescope --add ${shellWord(added[0] ?? outside)} --reason ${shellWord(`widen for ${outside}`)}`
            : `Only ${ownerOf(contract)} can rescope this contract.`,
          segmentDetail(bashClass, [outside, ...rawPaths]),
        ],
        paths,
        runId: contract.id,
      });
    }
    if (loadConfig(root)?.sandbox?.required === true) {
      const outside = outsideScope[0];
      return refuse({
        subject: outside,
        rule: "sandbox",
        trigger: "path",
        contract,
        sessionId: event.session_id,
        fix: startCommand(`unblock ${outside}`, [outside], { force: ownsRun(contract, event.session_id), root, user: true }),
        detail: "Required sandbox has no contract profile for an unbound path.",
        paths,
        runId: null,
      });
    }
    return {
      allow: true,
      reason: `outside this user contract's scope; unbound (${outsideScope.join(", ")})`,
      paths,
      op: "write",
      runId: null,
    };
  }
  if (outsideScope.length) {
    const p = outsideScope[0];
    const suggestion = p.includes("/") ? `${p.split("/")[0]}/**` : p;
    const owned = ownsRun(contract, event.session_id);
    const last = lastWriteAt(root, contract.id);
    const when = last ? `last write ${last}` : "no writes yet";
    const rescope = `ratchet task rescope --add ${shellWord(suggestion)} --reason ${shellWord(`widen for ${p}`)}`;
    const detail = owned
      ? [
          `${p} is outside scope [${scope.join(", ")}].`,
          `Widen this contract: ${rescope}`,
          `Or write inside the current scope: ${scope.join(", ")}.`,
          segmentDetail(bashClass, [p, ...rawPaths]),
        ]
      : [
          `${p} is outside scope [${scope.join(", ")}] of contract ${contract.id} (${ownerOf(contract)}, ${when}).`,
          "This caller does not own it; wait for it to finish.",
          `Only ${ownerOf(contract)} can run: ${rescope}`,
          segmentDetail(bashClass, [p, ...rawPaths]),
        ];
    return refuse({
      subject: p,
      rule: "scope",
      trigger: "path",
      contract,
      sessionId: event.session_id,
      fix: owned
        ? rescope
        : `use a path under ${shellWord(scope.join(", "))} instead of ${p}; ${ownerOf(contract)} owns rescope for ${contract.id}`,
      detail,
      paths,
      runId: contract.id,
    });
  }

  // Skill-order gates. A gate declares an artifact that must exist before a
  // pattern is writable. This is how a pstack skill stops being advice.
  for (const gate of contract.gates ?? []) {
    if (!gate?.artifact || !Array.isArray(gate.before) || !gate.before.length) continue;
    if (fs.existsSync(path.join(root, gate.artifact))) continue;
    for (const p of repoPaths) {
      // The artifact is the way out of the gate; writing it must stay allowed.
      if (p === gate.artifact) continue;
      if (matchesAny(p, gate.before)) {
        return refuse({
          subject: p,
          rule: "skill gate",
          trigger: "path",
          contract,
          sessionId: event.session_id,
          fix: `write ${gate.artifact} first; it opens the gate for ${p}`,
          detail: [
            `Skill gate: ${gate.message || `write ${gate.artifact} first`} [missing ${gate.artifact}]`,
            segmentDetail(bashClass, [p, ...rawPaths]),
          ],
          paths,
          runId: contract.id,
          gate: gate.artifact,
        });
      }
    }
  }

  const state = loadState(root, contract.id);
  const nextFiles = new Set(state.files);
  // Bash paths are inferred, not observed. Charging them against the file
  // budget turned read-only greps and commit messages into "files". Only
  // explicit write tools and non-scratch paths count.
  if (kind !== "bash") {
    for (const p of repoPaths) if (!isScratchPath(p)) nextFiles.add(p);
  }
  if (nextFiles.size > contract.budgets.maxFiles) {
    const added = [...nextFiles].find((p) => !state.files.has(p)) ?? paths[0];
    const escalate = `ratchet task escalate --max-files ${nextFiles.size} --reason ${shellWord(`file budget for ${added}`)}`;
    return refuse({
      subject: added,
      rule: "file budget",
      trigger: "path",
      contract,
      sessionId: event.session_id,
      fix: escalate,
      detail: [
        `File budget exceeded: ${nextFiles.size} > ${contract.budgets.maxFiles}.`,
        `Escalate on the record: ${escalate}`,
      ],
      paths,
      runId: contract.id,
    });
  }
  if (state.writes + 1 > contract.budgets.maxWrites) {
    const escalate = `ratchet task escalate --max-writes ${state.writes + 1} --reason ${shellWord(`write budget for ${paths[0]}`)}`;
    return refuse({
      subject: paths[0],
      rule: "write budget",
      trigger: "path",
      contract,
      sessionId: event.session_id,
      fix: escalate,
      detail: [
        `Write budget exceeded: ${state.writes + 1} > ${contract.budgets.maxWrites}.`,
        `Escalate on the record: ${escalate}`,
      ],
      paths,
      runId: contract.id,
    });
  }

  return addSandbox({ allow: true, reason: note, paths, op: "write", runId: contract.id });
}

/** Persist the decision, with file content redacted to a length. */
export function record(root, event, decision) {
  const input = event.input ?? {};
  // A denial with no contract has no run to attach to. Keep it in a repo-level
  // trail so "the gate refused a write while idle" is visible after the fact.
  const file = decision.runId ? eventsPath(root, decision.runId) : path.join(stateDir(root), "events.jsonl");
  appendJsonl(file, {
    ts: new Date().toISOString(),
    harness: event.harness ?? "unknown",
    session_id: event.session_id ?? null,
    agent: event.agent ?? null,
    tool: event.tool ?? "unknown",
    op: decision.op,
    paths: decision.paths ?? [],
    decision: decision.allow ? "allow" : "deny",
    reason: decision.reason ?? null,
    rule: decision.rule ?? undefined,
    trigger: decision.trigger ?? undefined,
    caller: decision.caller ?? undefined,
    fix: decision.allow ? undefined : decision.fix ?? undefined,
    unresolved: Boolean(decision.unresolved),
    disabled: Boolean(decision.disabled),
    sandbox: decision.sandbox
      ? { backend: decision.sandbox.backend ?? null, enforced: Boolean(decision.sandbox.enforced) }
      : undefined,
    gate: decision.gate ?? undefined,
    delegate: decision.delegate ?? undefined,
    content_length: typeof input.content === "string" ? input.content.length : undefined,
    command: typeof input.command === "string" ? input.command.slice(0, 500) : undefined,
  });
}

#!/usr/bin/env node
// @ts-check
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { spawn, spawnSync } from "node:child_process";
import {
  appendJsonl,
  ensureDir,
  findRoot,
  readJson,
  readJsonl,
  readText,
  repoRel,
  stateDir,
  timestampId,
  writeJson,
  writeText,
} from "../lib/fsx.mjs";
import {
  addSessionAlias,
  allRuns,
  checksPath,
  clearCurrent,
  configPath,
  contractSessions,
  createContract,
  currentId,
  defaultConfig,
  detectChecks,
  eventsPath,
  isWriterContract,
  latestRun,
  liveRuns,
  loadConfig,
  loadRun,
  loadRunForSession,
  remainingBudget,
  runDir,
  runFinished,
  saveConfig,
  saveContract,
} from "../lib/contract.mjs";
import { decide, isScratchPath, loadState, record, toolKind, writeTargets } from "../lib/decide.mjs";
import { runChecks, saveChecks } from "../lib/checks.mjs";
import { BRIEF_FILE, QUESTIONS, parseAnswers, renderBrief, scaffoldBrief, validateBrief } from "../lib/brief.mjs";
import { verifyProblem } from "../lib/verify.mjs";
import { EventError, appendEvent, parseEvent } from "../lib/events.mjs";
import { evaluateStop } from "../lib/stop.mjs";
import { runPostChecks } from "../lib/post-checks.mjs";
import { computeCheckSurface, diffCheckSurface, lockCheckSurface } from "../lib/check-surface.mjs";
import { taskChanges, taskScopeViolations, changedPaths } from "../lib/scope-audit.mjs";
import { preCommitReport } from "../lib/precommit.mjs";
import { cleanViolation, headCommit } from "../lib/clean.mjs";
import { withStateLock } from "../lib/lock.mjs";
import { buildEvidence, evidenceClean } from "../lib/evidence.mjs";
import { buildDigest } from "../lib/digest.mjs";
import { ciStatus, commitForRun } from "../lib/ci.mjs";
import { architectureCheck } from "../lib/architecture.mjs";
import { APPROVABLE_RULES } from "../lib/classify.mjs";
import { DELEGATE_RULE } from "../lib/delegate.mjs";
import {
  buildProfile,
  detectSandbox,
  quote as shellQuote,
  runSandboxed,
  SEATBELT,
  summarizeSandboxEvidence,
} from "../lib/sandbox.mjs";
import {
  audit as auditBrowser,
  ensure as ensureBrowser,
  probe as probeBrowser,
  request as requestBrowser,
  socketPath as browserSocketPath,
  startServer as startBrowserServer,
} from "../lib/browser.mjs";
import { routePrompt, writerConflictHint, writerWorktreeHint } from "../lib/route.mjs";
import { rootForEvent, repoBoundary, isUserRoot } from "../lib/roots.mjs";
import { matchesAny } from "../lib/glob.mjs";
import { auditRules } from "../lib/rules.mjs";
import { syncAgents } from "../lib/agents-md.mjs";
import { fastForwardMerge, inspectMerge, mergeRecordPath } from "../lib/merge.mjs";
import { recordReview } from "../lib/review.mjs";
import { applyHistory } from "../lib/history.mjs";
import {
  ORDER,
  LABEL,
  CLAUDE_HOOK_EVENTS,
  CODEX_HOOK_EVENTS,
  detectHarnesses,
  detectedScopes,
  installHarness,
  isCurrentAdapter,
  planAdapterUpdates,
  updateAdapters,
  scopePaths,
  uninstallHarness,
  loadManifest,
  saveManifest,
  which,
  dshPaths,
  DSH_PATCH_ID,
  DSH_PATCH_START,
  fenceCapability,
} from "../lib/harnesses.mjs";
import { opencodeConfigDir } from "../lib/platform.mjs";
import readline from "node:readline/promises";
import os from "node:os";
import { codexHome, findRatchetHooks, hookTrustHash, readTrustHash } from "../lib/codex-trust.mjs";

const BOOLEAN = new Set([
  "force", "read-only", "json", "check", "install", "all", "help", "version",
  "user", "project", "yes", "dry-run", "global", "pstack", "bend", "require-clean",
  "require-brief", "brief", "init", "apply", "overwrite", "attest",
]);


function parseArgs(argv) {
  const positional = [];
  /** @type {Record<string, string[]|boolean[]>} */
  const flags = {};
  const add = (key, value) => {
    flags[key] ??= [];
    /** @type {any[]} */ (flags[key]).push(value);
  };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === "--") {
      positional.push(...argv.slice(i + 1));
      break;
    }
    if (arg === "-h") {
      add("help", true);
      continue;
    }
    if (!arg.startsWith("--")) {
      positional.push(arg);
      continue;
    }
    const body = arg.slice(2);
    const eq = body.indexOf("=");
    if (eq >= 0) {
      add(body.slice(0, eq), body.slice(eq + 1));
      continue;
    }
    if (BOOLEAN.has(body)) {
      add(body, true);
      continue;
    }
    const next = argv[i + 1];
    if (next === undefined || next.startsWith("--")) {
      add(body, true);
    } else {
      add(body, next);
      i++;
    }
  }
  return {
    positional,
    has: (k) => Boolean(flags[k]),
    one: (k, fallback = undefined) => {
      const v = flags[k];
      return Array.isArray(v) ? v[v.length - 1] : fallback;
    },
    all: (k) => {
      const v = flags[k];
      if (!v) return [];
      return /** @type {any[]} */ (v).filter((x) => typeof x === "string");
    },
  };
}

function out(text = "") {
  process.stdout.write(text + "\n");
}

// `ratchet status | head` closes stdout early. That is a closed pipe, not a
// command failure, and a stack trace buries the output that did print.
process.stdout.on("error", (error) => {
  if (error?.code === "EPIPE") process.exit(0);
  throw error;
});

function fail(text, code = 1) {
  process.stderr.write(text + "\n");
  process.exit(code);
}

/** `--scope "src/**,tests/**"` is common input; accept it as two patterns. */
function splitGlobs(values) {
  return values
    .flatMap((value) => String(value).split(","))
    .map((value) => value.trim())
    .filter(Boolean);
}

function shortHash(hash) {
  return hash ? String(hash).slice(0, 12) : "none";
}

/** Resolve the verify commands for a new task contract. */
function taskVerify(args, config) {
  if (args.has("attest")) {
    if (args.one("verify") === true || args.all("verify").length) {
      fail(
        [
          "REFUSED: an attested contract runs no verify command.",
          "Remove --verify, or start without --attest to run a command.",
          "An attestation records who reviewed the work; it never stands in for a command that can fail.",
        ].join("\n"),
      );
    }
    if (args.has("bend")) {
      fail(
        [
          "REFUSED: --bend needs a runnable proof command.",
          "An attested contract runs no commands, so it cannot satisfy the Bend gate.",
        ].join("\n"),
      );
    }
    // The declaration names the check. Configured checks are defaults for a
    // command-backed contract; an attestation is a deliberate alternative for
    // work a command cannot judge (a document, a design review).
    return [];
  }
  if (args.one("verify") === true) {
    fail(
      '--verify needs a command. Example: ratchet task start --role coder --goal "..." --scope "src/**" --verify "npm test"',
    );
  }
  if (args.all("verify").length) return args.all("verify");
  return [
    ...(config.checks ?? []).map((check) => check.cmd),
    ...(args.has("bend") ? [`${process.env.BEND_BIN || "bend"} PROOF.bend --check-only`] : []),
  ];
}

function taskReadOnly(args) {
  const role = String(args.one("role", "coder"));
  return args.has("read-only") || ["reviewer", "scout", "researcher"].includes(role);
}

/** A refusal has to name the command that fixes it, not only the rule. */
function verifyRefusal(problem, { command, readOnly = null }) {
  if (problem.kind === "noop") {
    const list = problem.noop.map((cmd) => `"${cmd}"`).join(", ");
    return [
      `REFUSED: verify command cannot fail: ${list}`,
      "A command that is only true, :, echo, printf, exit 0, or whitespace certifies nothing.",
      `Pass a real command instead: ${command}`,
      "or add checks to .ratchet/config.json (ratchet init detects them).",
      ...(readOnly ? [readOnly] : []),
    ].join("\n");
  }
  return [
    "REFUSED: no verify command.",
    "A non-read-only contract must run at least one command that can fail.",
    `Pass one: ${command}`,
    "or add checks to .ratchet/config.json (ratchet init detects them).",
    "If no command can judge this work (a document, a design review), declare an attested check instead:",
    "  ratchet task start --attest --role coder --goal \"...\" --scope \"docs/**\"",
    ...(readOnly ? [readOnly] : []),
  ].join("\n");
}

/**
 * check and done re-read the requirements file the contract was started with.
 * A disappearing or edited brief refuses the same way a changed check surface
 * does; `ratchet amend --brief` is the explicit, recorded way to accept it.
 */
function assertBriefIntact(root, contract) {
  if (!contract.requireBrief) return;
  const brief = validateBrief(root);
  if (!brief.exists) {
    fail(
      [
        `REFUSED: this contract requires ${BRIEF_FILE}, but the file is missing.`,
        "Restore it (for example: git checkout -- .ratchet/requirements.md),",
        'or close the contract without claiming success: ratchet abandon --reason "requirements file removed"',
      ].join("\n"),
    );
  }
  if (!brief.ok) {
    fail(
      [
        `REFUSED: ${BRIEF_FILE} is missing required sections: ${brief.missing.join(", ")}`,
        "Fill them in, then run: ratchet brief --check",
      ].join("\n"),
    );
  }
  if (brief.hash !== contract.requirementsHash) {
    fail(
      [
        `REFUSED: ${BRIEF_FILE} changed since ${contract.id} started (${shortHash(contract.requirementsHash)} -> ${shortHash(brief.hash)}).`,
        'If the change is intended, run: ratchet amend --brief --reason "..."',
        "Otherwise restore the file before check/done.",
      ].join("\n"),
    );
  }
}

function requireConfig(root) {
  const config = loadConfig(root);
  if (!config) fail(`No .ratchet/config.json at ${root}. Run: ratchet init`);
  return config;
}

/** A value flag such as `--session` or `--thread`. A bare flag is a usage error. */
function flagValue(args, key) {
  const value = args.one(key);
  if (value === undefined) return null;
  if (value === true) fail(`--${key} needs a value`);
  const text = String(value).trim();
  return text || null;
}

/**
 * Resolve the contract a CLI command acts on. A session sees its own contract
 * (lead session or worker alias) first, then the manual current pointer. The
 * pointer never lends a session-bound contract to a different session.
 */
function contractForSession(root, sessionId) {
  if (sessionId) return loadRunForSession(root, sessionId);
  const current = loadRun(root);
  if (!current || runFinished(root, current.id)) return null;
  // One live session-led contract is unambiguous for an auto-routed task;
  // two or more are not, and the caller must name the session. A manual
  // contract with bound workers is still the CLI's.
  if (String(current.session_id ?? "").trim()) {
    const live = liveRuns(root);
    return live.length === 1 && live[0].id === current.id ? current : null;
  }
  return current;
}

function sessionBoundCurrent(root) {
  const current = loadRun(root);
  return current && !runFinished(root, current.id) && String(current.session_id ?? "").trim() ? current : null;
}

function sessionBoundMessage(contract) {
  const lead = leadSession(contract) || "<id>";
  return [
    `the current contract ${contract.id} is bound to session ${lead}.`,
    `Pass it explicitly: ratchet check --session ${lead}`,
    `or run: ratchet done --session ${lead}`,
  ].join("\n");
}

function requireContract(root, sessionId = null) {
  const contract = contractForSession(root, sessionId);
  if (!contract) {
    if (!sessionId) {
      const current = sessionBoundCurrent(root);
      if (current) fail(sessionBoundMessage(current));
    }
    fail(
      sessionId
        ? `No active task contract for session ${sessionId}. Run: ratchet task start --session ${sessionId} --role coder --goal "..." --scope "src/**"`
        : "No active task contract. Run: ratchet task start --role coder --goal \"...\" --scope \"src/**\"",
    );
  }
  return contract;
}

function describeSession(contract) {
  const lead = leadSession(contract);
  const aliases = Array.isArray(contract.aliases) ? contract.aliases.filter(Boolean) : [];
  if (lead && aliases.length) return `${lead}  workers: ${aliases.join(", ")}`;
  if (lead) return lead;
  if (aliases.length) return `manual  workers: ${aliases.join(", ")}`;
  return "manual";
}

/** Abandon a live contract without claiming the work is done. */
function abandonLive(root, contract, reason) {
  const result = resultFor(root, contract, null, { verdict: "abandoned", reason });
  writeJson(path.join(runDir(root, contract.id), "result.json"), result);
}

function relativeToRoot(root, p) {
  return repoRel(root, path.resolve(root, p));
}

function commandInit(args) {
  const root = path.resolve(String(args.one("root", process.cwd())));
  const exists = fs.existsSync(configPath(root));
  if (exists && !args.has("force")) {
    fail(`.ratchet/config.json already exists at ${root}. Use --force to replace it.`);
  }
  const config = defaultConfig(root);
  // A git worktree shares history with its main checkout but not its working
  // tree. Inherit the policy that describes the project (checks, gates), never
  // the main checkout's runs or current pointer: state stays worktree-local.
  const main = commonRepoRoot(root);
  const inherited = main ? loadConfig(main) : null;
  if (inherited) {
    for (const key of ["checks", "post", "gates", "sandbox", "architecture"]) {
      if (inherited[key] !== undefined) config[key] = inherited[key];
    }
    config.inheritedFrom = main;
  }
  saveConfig(root, config);
  ensureDir(path.join(stateDir(root), "runs"));
  writeText(path.join(stateDir(root), ".gitignore"), "runs/\nlast-check.json\nevents.jsonl\ncurrent\ninstall.json\nci-cache.json\nstate.lock\n");
  const rules = path.join(stateDir(root), "rules.tsv");
  if (!fs.existsSync(rules)) writeText(rules, "rule\tlayer\tenforcer\tproof\n");
  out(`ratchet init: ${root}`);
  if (inherited) {
    out(`inherited: ${config.checks.length} check(s) from ${main} (worktree; state stays here)`);
  }
  out(`checks: ${config.checks.length ? config.checks.map((c) => c.id).join(", ") : "none detected"}`);
  out("");
  out("next:");
  out(`  ratchet install --project --harness pi,claude,opencode,t3,codex`);
  out(`  ratchet brief --init     # optional intake; task start --require-brief locks it`);
  out(`  ratchet task start --role coder --goal "what you are changing" --scope "src/**" --verify "npm test"`);
  out("  ratchet check");
  out("  ratchet done");
}

/**
 * The main checkout for a git worktree, or null in a normal repo. A worktree's
 * `.git` is a file naming `<main>/.git/worktrees/<name>`; asking git for the
 * common dir handles relative and absolute layouts.
 */
function commonRepoRoot(root) {
  const result = spawnSync("git", ["rev-parse", "--git-common-dir"], { cwd: root, encoding: "utf8" });
  if (result.status !== 0) return null;
  const common = path.resolve(root, String(result.stdout || "").trim());
  const main = path.basename(common) === ".git" ? path.dirname(common) : common;
  return path.resolve(main) === path.resolve(root) ? null : main;
}

/**
 * `--user` roots a contract at $HOME. From inside a checkout that is the wrong
 * root: it produces a home contract that either cannot write the repo or, with
 * a wide scope, becomes a global gate. Point at the repo instead.
 */
function refuseUserFromRepo(root, userMode) {
  if (!userMode) return;
  const repo = repoBoundary(process.cwd());
  if (!repo || path.resolve(repo) === path.resolve(root)) return;
  fail(
    [
      `REFUSED: --user roots the contract at ${root}.`,
      `You are inside ${repo}.`,
      "Start it there instead:",
      '  ratchet task start --role coder --goal "..." --scope "src/**" --verify "npm test"',
      "A repo contract owns its own files; --user is for paths outside every checkout.",
    ].join("\n"),
  );
}

/**
 * Requirements intake. The file is the artifact; flags let an agent work
 * non-interactively. Interactive prompts only run when stdin is a terminal.
 */
async function commandBrief(args) {
  const root = findRoot(process.cwd());
  const target = path.join(root, BRIEF_FILE);

  if (args.has("init")) {
    if (fs.existsSync(target) && !args.has("force")) {
      fail(
        [
          `${BRIEF_FILE} already exists at ${target}.`,
          "Validate it with: ratchet brief --check",
          "Replace it with the empty template: ratchet brief --init --force",
        ].join("\n"),
      );
    }
    writeText(target, scaffoldBrief());
    out(`brief:  ${target}`);
    out("next:   fill every section, then run: ratchet brief --check");
    return;
  }

  if (args.has("from")) {
    const source = flagValue(args, "from");
    if (!source) fail("brief --from needs a file path. Example: ratchet brief --from answers.json");
    const file = path.resolve(root, source);
    let raw = "";
    try {
      raw = fs.readFileSync(file, "utf8");
    } catch {
      fail(`cannot read answers file: ${file}. Write it, or run: ratchet brief --init`);
    }
    let answers;
    try {
      answers = parseAnswers(raw, file);
    } catch (err) {
      fail(
        [
          `brief: ${err.message}`,
          'Expected a JSON object keyed by question key or heading, or Markdown with "## <heading>" sections.',
          "Run: ratchet brief --init to see the headings.",
        ].join("\n"),
      );
    }
    const existed = fs.existsSync(target);
    writeText(target, renderBrief(answers));
    const check = validateBrief(root);
    out(`brief:  ${target}${existed ? " (replaced)" : ""}`);
    if (!check.ok) {
      out(`missing: ${check.missing.join(", ")}`);
      out("next:   fill them, then run: ratchet brief --check");
      return;
    }
    out(`hash:   ${check.hash}`);
    out("valid. Start the contract with: ratchet task start --require-brief ...");
    return;
  }

  if (args.has("check")) {
    const result = validateBrief(root);
    if (!result.exists) {
      fail(`no ${BRIEF_FILE} at ${target}. Run: ratchet brief --init`);
    }
    if (!result.ok) {
      fail(
        [
          `brief is incomplete: ${result.missing.join(", ")}`,
          `Fill ${BRIEF_FILE}, then run: ratchet brief --check`,
        ].join("\n"),
      );
    }
    out(`brief: valid  ${target}`);
    out(`hash:  ${result.hash}`);
    return;
  }

  if (!process.stdin.isTTY) {
    fail(
      [
        "brief is non-interactive without a mode.",
        "Run: ratchet brief --init  (then fill the file and run: ratchet brief --check)",
        "or render an answers file: ratchet brief --from answers.json",
      ].join("\n"),
    );
  }

  if (fs.existsSync(target) && !args.has("force")) {
    fail(
      [
        `${BRIEF_FILE} already exists at ${target}.`,
        "Validate it with: ratchet brief --check",
        "Answer again and replace it: ratchet brief --force",
      ].join("\n"),
    );
  }
  const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
  const answers = {};
  try {
    for (const question of QUESTIONS) {
      const answer = (await rl.question(`${question.heading}\n${question.prompt}\n> `)).trim();
      answers[question.key] = answer;
    }
  } finally {
    rl.close();
  }
  writeText(target, renderBrief(answers));
  const check = validateBrief(root);
  out(`brief:  ${target}`);
  if (check.ok) {
    out("valid. Start the contract with: ratchet task start --require-brief ...");
  } else {
    out(`missing: ${check.missing.join(", ")}. Fill them, then run: ratchet brief --check`);
  }
}

/** The lead session on a contract. Empty for a manual contract. */
function leadSession(contract) {
  const lead = contract?.session_id;
  return lead === undefined || lead === null ? "" : String(lead).trim();
}

/** "  (escalated 2x)" when a contract's budget moved. */
function escalations(contract) {
  const count = (contract.budgetAmendments ?? []).length;
  return count ? `  (escalated ${count}x)` : "";
}

/** "  (rescoped 2x)" when a contract's write scope moved. */
function rescopes(contract) {
  const count = (contract.scopeAmendments ?? []).length;
  return count ? `  (rescoped ${count}x)` : "";
}

/**
 * Destructive commands act as the contract's lead. A worker alias inherits the
 * boundary for guard and check purposes, but it cannot close or amend the
 * lead's run: that would let a subagent end its parent's contract. A manual
 * contract has no lead: it belongs to the human CLI, and a session reaching it
 * through the fallback pointer must not close, amend, rescope, or abandon it.
 */
function assertLeadOwner(contract, sessionId, command) {
  if (!sessionId) return;
  const lead = leadSession(contract);
  if (!lead) {
    const retry =
      {
        done: "ratchet done",
        abandon: 'ratchet abandon --reason "..."',
        amend: 'ratchet amend --reason "..."',
        rescope: 'ratchet task rescope --add "glob" --reason "..."',
        escalate: 'ratchet task escalate --max-writes N --reason "..."',
        approve: 'ratchet approve --rule <rule> --reason "..."',
      }[command] ?? `ratchet ${command}`;
    fail(
      [
        `${contract.id} is a manual contract; it belongs to the CLI, not session ${sessionId}.`,
        `run: ${retry}  (without --session)`,
      ].join("\n"),
    );
  }
  if (lead === sessionId) return;
  fail(
    [
      `session ${sessionId} is a worker alias of ${contract.id}; the lead session ${lead} owns it.`,
      `run: ratchet ${command} --session ${lead}`,
    ].join("\n"),
  );
}

function commandTaskBind(root, args, sessionId) {
  if (!sessionId) fail("task bind needs --session <child-id>");
  const runId = flagValue(args, "run");
  const leadArg = flagValue(args, "lead");

  // Five delegates can bind at once. Resolve, validate and write under one lock
  // so the last writer cannot erase an alias and no Windows reader has the
  // contract open while another process renames it.
  const bound = withStateLock(root, () => {
    let contract = null;
    if (runId) {
      contract = loadRun(root, runId);
      if (!contract) return { error: `no run ${runId}` };
    } else if (leadArg) {
      const found = loadRunForSession(root, leadArg);
      contract = found && contractSessions(found).includes(leadArg) ? found : null;
      if (!contract) return { error: `no contract is bound to lead session ${leadArg}` };
    } else {
      contract = loadRun(root);
      if (contract && runFinished(root, contract.id)) contract = null;
    }
    if (!contract) {
      return { error: "No active task contract to bind. Pass --run <id> or --lead <session-id>, or start one first." };
    }
    if (runFinished(root, contract.id)) return { error: `run ${contract.id} is already closed` };

    const fresh = loadRun(root, contract.id);
    if (!fresh || runFinished(root, fresh.id)) return { closed: true, id: contract.id };
    if (contractSessions(fresh).includes(sessionId)) return { already: true, contract: fresh };

    // A session belongs to one boundary. Moving it silently would let a worker
    // escape the lead's scope by re-binding, so refuse and name the owner.
    const owner = allRuns(root)
      .filter((other) => !runFinished(root, other.id) && other.id !== fresh.id)
      .find((other) => contractSessions(other).includes(sessionId));
    if (owner) return { owner, contract: fresh };

    addSessionAlias(fresh, sessionId);
    // Binding is metadata on the contract, not a new current pointer: it must not
    // shift the CLI fallback away from the run a human is working on.
    saveContract(root, fresh, { pointer: false });
    return { contract: fresh };
  });

  if (bound.error) fail(bound.error);
  if (bound.closed) fail(`run ${bound.id} is already closed`);
  if (bound.already) {
    out(`already bound: ${sessionId} -> ${bound.contract.id}`);
    return;
  }
  if (bound.owner) {
    fail(
      [
        `session ${sessionId} is already bound to ${bound.owner.id} (${describeSession(bound.owner)})`,
        `close that contract first: ratchet done --session ${leadSession(bound.owner) || "<lead>"}`,
        `or close one run directly: ratchet abandon --run ${bound.owner.id} --reason "..."`,
      ].join("\n"),
    );
  }
  const contract = bound.contract;
  out(`BOUND  ${sessionId}`);
  out(`contract: ${contract.id}  (${contract.goal})`);
  out(`scope:    ${contract.scope.join(", ") || "(none)"}`);
  out("the worker inherits this contract's scope, budgets, checks, and evidence");
}

/**
 * Raise a live contract's budget on the record. The budget is a guard against
 * silent scope creep, not a life sentence: when the work is real and the
 * estimate was low, escalate and keep the evidence instead of abandoning the
 * run and starting over. Lowering a budget is not an escalation.
 */
function commandTaskEscalate(root, args, sessionId) {
  const contract = requireContract(root, sessionId);
  assertLeadOwner(contract, sessionId, "escalate");
  const reason = String(args.one("reason", "")).trim();
  if (!reason) {
    fail('escalate needs --reason "..." so the audit trail records why the budget moved');
  }

  const current = {
    maxFiles: Number(contract.budgets?.maxFiles ?? 0),
    maxWrites: Number(contract.budgets?.maxWrites ?? 0),
  };
  const next = { ...current };
  let changed = false;
  for (const [flag, key, label] of [
    ["max-files", "maxFiles", "files"],
    ["max-writes", "maxWrites", "writes"],
  ]) {
    const raw = args.one(flag);
    if (raw === undefined) continue;
    const value = Number(raw);
    if (!Number.isInteger(value) || value < 1) fail(`--${flag} must be a positive integer`);
    if (value <= current[key]) {
      fail(`escalate only raises a budget: ${label} is already ${current[key]}, got ${value}`);
    }
    next[key] = value;
    changed = true;
  }
  if (!changed) fail("escalate needs --max-files N or --max-writes N");

  const amendment = { at: new Date().toISOString(), reason, from: current, to: next };
  contract.budgets = { ...(contract.budgets ?? {}), ...next };
  contract.budgetAmendments = [...(contract.budgetAmendments ?? []), amendment];
  saveContract(root, contract, { pointer: false });

  const parts = [];
  if (next.maxFiles !== current.maxFiles) parts.push(`files ${current.maxFiles} -> ${next.maxFiles}`);
  if (next.maxWrites !== current.maxWrites) parts.push(`writes ${current.maxWrites} -> ${next.maxWrites}`);
  out(`ESCALATED  ${contract.id}`);
  out(`reason:    ${reason}`);
  out(`budgets:   ${parts.join(", ")}`);
  out(`record:    ${contract.budgetAmendments.length} budget amendment(s) in the contract`);
  out("next:      retry the denied write");
}

/**
 * Widen a live contract's write scope on the record. The run, base, event log,
 * and certificate stay the same, so observed writes keep their attribution; a
 * successor would split all four. Add-only: narrowing after writes would hide
 * work the certificate already covers.
 */
function commandTaskRescope(root, args, sessionId) {
  const contract = requireContract(root, sessionId);
  assertLeadOwner(contract, sessionId, "rescope");
  if (contract.readOnly) {
    fail(`contract ${contract.id} is read-only; scope does not widen it. Start a new contract.`);
  }
  const reason = String(args.one("reason", "")).trim();
  if (!reason) {
    fail('rescope needs --reason "..." so the audit trail records why the scope moved');
  }
  for (const value of args.all("add")) {
    if (/\s/.test(String(value).trim()) && !String(value).includes(",")) {
      fail('--add takes one glob per flag. Repeat --add, or separate globs with commas: --add "src/**,tests/**"');
    }
  }
  const candidates = splitGlobs(args.all("add")).map((value) => normaliseScope(root, value, "--add"));
  if (!candidates.length) fail('rescope needs --add "glob" (repeat --add for more than one)');

  const from = [...(contract.scope ?? [])];
  const added = [...new Set(candidates)].filter((glob) => !from.includes(glob));
  if (!added.length) {
    out(`no scope change: ${from.join(", ") || "(none)"} already covers ${candidates.join(", ")}`);
    return;
  }

  const to = [...from, ...added];
  const amendment = { at: new Date().toISOString(), reason, added, from, to };
  contract.scope = to;
  contract.scopeAmendments = [...(contract.scopeAmendments ?? []), amendment];
  saveContract(root, contract, { pointer: false });

  out(`RESCOPED  ${contract.id}`);
  out(`reason:   ${reason}`);
  out(`scope:    ${from.join(", ") || "(none)"} -> ${to.join(", ")}`);
  out(`record:   ${contract.scopeAmendments.length} scope amendment(s); same run, current unchanged`);
  out("next:     retry the denied write");
}

/**
 * User-scope state lives at $HOME/.ratchet. It is explicit: `task start --user`
 * creates it, and a nested repo's .ratchet still wins for paths inside that
 * repo because the adapter walks up from the target.
 */
function ensureUserState(root) {
  const existing = loadConfig(root);
  if (existing) return existing;
  const config = defaultConfig(root);
  saveConfig(root, config);
  ensureDir(path.join(stateDir(root), "runs"));
  writeText(
    path.join(stateDir(root), ".gitignore"),
    "runs/\nlast-check.json\nevents.jsonl\ncurrent\ninstall.json\nci-cache.json\nstate.lock\n",
  );
  const rules = path.join(stateDir(root), "rules.tsv");
  if (!fs.existsSync(rules)) writeText(rules, "rule\tlayer\tenforcer\tproof\n");
  out(`user state: ${path.join(root, ".ratchet")}`);
  return config;
}

/** Scope globs are repo-relative. Accept ~/ and absolute forms inside the root. */
function normaliseScope(root, value, flag = "--scope") {
  let text = String(value).replaceAll("\\", "/");
  if (text === "~") text = root;
  else if (text.startsWith("~/")) text = path.join(root, text.slice(2));
  // Scope globs are repo-relative. `..` in any position would escape the root,
  // whether the glob is absolute or written as `../x`.
  if (text.split("/").includes("..")) fail(`${flag} ${value} is outside ${root}`);
  if (path.isAbsolute(text)) {
    const rel = path.relative(root, text);
    if (rel === ".." || rel.startsWith(`..${path.sep}`) || path.isAbsolute(rel)) {
      fail(`${flag} ${value} is outside ${root}`);
    }
    text = rel.split(path.sep).join("/");
  }
  return text;
}

/**
 * The ownership and one-writer rules for `task start`. The caller runs it once
 * for an early answer and again under the state lock, where it is authoritative:
 * two starts that both read the live set before either saves both used to pass.
 * A refusal is returned as lines, never raised, so the lock is always released.
 */
function startAdmission(root, { sessionId = null, userRoot = false, readOnly = false, role = "coder", force = false }) {
  const live = liveRuns(root);
  const owned = sessionId
    ? live.filter((contract) => leadSession(contract) === sessionId)
    : live.filter((contract) => !String(contract.session_id ?? "").trim());
  const workerFor = sessionId
    ? live.filter(
        (contract) =>
          !owned.includes(contract) &&
          contractSessions(contract).includes(sessionId) &&
          leadSession(contract) !== sessionId,
      )
    : [];

  if (workerFor.length) {
    const first = workerFor[0];
    return {
      refusal: [
        `session ${sessionId} is bound as a worker alias of ${first.id} (lead: ${leadSession(first) || "manual"})`,
        "a worker does not start a second contract; its lead owns the boundary",
        `finish it with: ratchet done --session ${leadSession(first) || "<lead>"}`,
        `or close it with: ratchet abandon --run ${first.id} --reason "..."`,
      ],
    };
  }

  // A repo root has one index and one staging area: a reader may join, but a
  // second writer must take its own worktree. Only two writers conflict on the
  // staging area, so a reader or deploy may join a writer across the
  // manual/session boundary in either direction.
  const otherLive = live.filter(
    (contract) => !owned.includes(contract) && !workerFor.includes(contract),
  );
  if (!userRoot && !readOnly && role !== "deploy") {
    const writer = otherLive.find((contract) => isWriterContract(contract));
    if (writer) return { refusal: writerConflictHint(root, writer, sessionId) };
  }

  // A live contract the caller does not force away is the first refusal: it
  // names the owner and the two ways out.
  if (owned.length && !force) {
    const first = owned[0];
    return {
      refusal: [
        `a contract is still live: ${first.id}`,
        sessionId ? `finish it with: ratchet done --session ${sessionId}` : "finish it with: ratchet done",
        sessionId
          ? `or close it with: ratchet abandon --session ${sessionId} --reason "..."`
          : 'or close it with: ratchet abandon --reason "..."',
        "or replace it with: ratchet task start --force ... (records the old one as abandoned)",
        ...(!userRoot && isWriterContract(first)
          ? ["or run the new task in a separate worktree:", writerWorktreeHint(root, first)]
          : []),
      ],
    };
  }

  return { live, owned };
}

function commandTask(args) {
  const sub = args.positional[0];
  const userMode = args.has("user");
  const root = userMode ? os.homedir() : findRoot(process.cwd());
  refuseUserFromRepo(root, userMode);
  const userRoot = isUserRoot(root);
  const config = userMode ? ensureUserState(root) : requireConfig(root);
  const sessionId = flagValue(args, "session");

  if (sub === "status") {
    const contract = requireContract(root, sessionId);
    const state = loadState(root, contract.id);
    const checks = readJson(checksPath(root, contract.id), null);
    const budget = budgetFacts(contract, state);
    const { live, stranded } = statusInventory(root);
    out(`run:       ${contract.id}`);
    out(`root:      ${contract.root ?? root}`);
    out(`goal:      ${contract.goal}`);
    out(`role:      ${contract.role}${contract.readOnly ? " (read-only)" : ""}`);
    out(`session:   ${describeSession(contract)}`);
    out(`scope:     ${contract.scope.join(", ") || "(none)"}${rescopes(contract)}`);
    if (contract.requireBrief) out(`brief:     ${BRIEF_FILE} (${shortHash(contract.requirementsHash)})`);
    out(`verify:    ${verifyText(contract)}`);
    out(`budgets:   ${budget.used}${escalations(contract)}`);
    out(`remaining: ${budget.remaining}`);
    out(`last:      ${lastWriteLine(root, contract.id)}`);
    out(`checks:    ${checksText(checks)}`);
    out(`sandbox:   ${sandboxStatusText(root, contract)}`);
    renderLive(root, live, userRoot);
    renderStranded(root, stranded);
    return;
  }

  if (sub === "bind") {
    commandTaskBind(root, args, sessionId);
    return;
  }

  if (sub === "escalate") {
    commandTaskEscalate(root, args, sessionId);
    return;
  }

  if (sub === "rescope") {
    commandTaskRescope(root, args, sessionId);
    return;
  }

  if (sub !== "start") {
    fail(
      'usage: ratchet task start [--session <id>] [--user] --role coder --goal "..." --scope "src/**"\n' +
        "       ratchet task status [--session <id>]\n" +
        "       ratchet task bind --session <child-id> [--run <id> | --lead <session-id>]\n" +
        '       ratchet task escalate [--session <id>] --max-writes N --reason "..."\n' +
        '       ratchet task rescope [--session <id>] --add "glob" --reason "..."',
    );
  }

  const role = String(args.one("role", "coder"));
  const isDeploy = role === "deploy";
  const attestation = args.has("attest");
  if (isDeploy && args.all("scope").length) {
    fail("--role deploy takes no --scope: a deploy pushes commits and cannot edit files.");
  }
  if (isDeploy && attestation) {
    fail(
      [
        "REFUSED: a deploy contract needs a runnable check for the deployed commit.",
        "An attestation cannot prove a push reached CI; use a real command such as:",
        '  ratchet task start --role deploy --goal "ship main" --verify "gh run watch <run-id> --exit-status"',
      ].join("\n"),
    );
  }
  // A deploy pushes commits, so it may only start from a clean tree. The same
  // requirement refuses "deploy the working tree" before a push can try it.
  const requireClean = args.has("require-clean") || isDeploy;
  if (requireClean) {
    const dirty = cleanViolation(root, { id: "a new contract", requireClean: true });
    if (dirty) fail(dirty);
  }

  const readOnly = taskReadOnly(args);
  // A friendly early refusal keeps the familiar order: a live writer is named
  // before the new contract's arguments are judged. The same rule runs again
  // under the lock, where it is authoritative.
  const early = startAdmission(root, { sessionId, userRoot, readOnly, role, force: args.has("force") });
  if (early.refusal) fail(early.refusal.join("\n"));

  // Validate the contract's substance before admission can abandon the old one.
  // A contract without a check that can fail certifies nothing, and a required
  // brief must exist and be complete before its hash can be locked.
  const verify = taskVerify(args, config);
  // An attested contract is the declared alternative to a command. It still
  // cannot carry a command: that rule is enforced again at check time.
  if (!readOnly && !attestation) {
    const problem = verifyProblem(verify);
    if (problem) {
      fail(
        verifyRefusal(problem, {
          command: 'ratchet task start --role coder --goal "..." --scope "src/**" --verify "npm test"',
          readOnly:
            'Read-only is exempt: ratchet task start --read-only --role reviewer --goal "..." --scope "src/**"',
        }),
      );
    }
  }
  const requireBrief = args.has("require-brief");
  let requirementsHash = null;
  if (requireBrief) {
    const brief = validateBrief(root);
    if (!brief.exists) {
      fail(
        [
          `REFUSED: --require-brief needs ${BRIEF_FILE}.`,
          "Run: ratchet brief --init",
          "Fill every section, then: ratchet brief --check",
          "Then retry this start.",
        ].join("\n"),
      );
    }
    if (!brief.ok) {
      fail(
        [
          `REFUSED: ${BRIEF_FILE} is incomplete: ${brief.missing.join(", ")}`,
          "Fill those sections, then run: ratchet brief --check",
        ].join("\n"),
      );
    }
    requirementsHash = brief.hash;
  }

  const goal = String(args.one("goal", args.positional.slice(1).join(" ")) || "").trim();
  if (!goal) fail("task start needs --goal \"...\"");
  const scope = isDeploy
    ? []
    : (args.all("scope").length ? splitGlobs(args.all("scope")) : config.defaults?.scope ?? [])
        .map((value) => normaliseScope(root, value));
  if ((userMode || userRoot) && !readOnly && scope.includes("**")) {
    fail(
      `${userMode ? "--user" : "a user root"} refuses --scope "**": it would cover every path under the home directory. ` +
        'List the task paths instead, for example --scope "Documents/Resume/**".',
    );
  }
  for (const value of args.all("scope")) {
    if (/\s/.test(String(value).trim()) && !String(value).includes(",")) {
      fail('--scope takes one glob per flag. Repeat --scope, or separate globs with commas: --scope "src/**,tests/**"');
    }
  }
  if (!readOnly && !isDeploy && !scope.length) {
    fail('task start needs --scope (for example --scope "src/**" --scope "tests/**"), or pass --read-only.');
  }
  const deny = [...splitGlobs(config.defaults?.deny ?? []), ...splitGlobs(args.all("deny"))];
  const gates = [];
  if (args.has("pstack")) {
    gates.push(
      {
        artifact: ".ratchet/plan.md",
        before: ["src/**", "index.html", "styles.css"],
        message: "pstack /poteto-mode: write the chosen playbook and its steps to .ratchet/plan.md first",
      },
      {
        artifact: ".ratchet/sketch.md",
        before: ["src/**", "index.html", "styles.css"],
        message: "pstack /architect: sketch the types, signatures, and module shape in .ratchet/sketch.md first",
      },
    );
  }
  if (args.has("bend")) {
    gates.push({
      artifact: "LAWS.bend",
      before: ["**/*.bend"],
      message: "Bend: state the law in LAWS.bend before changing Bend code (the human owns the law; the agent owns the proof)",
    });
  }
  gates.push(...(config.gates ?? []));
  if (isDeploy) gates.length = 0;
  const scoped = gates.length
    ? [...new Set([...scope, ...gates.map((gate) => gate.artifact), ...(args.has("bend") ? ["PROOF.bend"] : [])])]
    : scope;
  const checkSurface = lockCheckSurface(root, verify);

  // Admission and the save are one critical section: two starts that both read
  // "no live writer" before either saved used to both create a writer. Nothing
  // inside raises, so the lock always releases.
  const outcome = withStateLock(root, () => {
    const fresh = startAdmission(root, {
      sessionId,
      userRoot,
      readOnly,
      role,
      force: args.has("force"),
    });
    if (fresh.refusal) return { refusal: fresh.refusal };

    // A contract the caller owns may be replaced on the record. This is how
    // --force keeps working without letting one session abandon another's run.
    for (const contract of fresh.owned) {
      abandonLive(root, contract, "superseded by a new contract (task start --force)");
    }

    const contract = createContract(root, {
      goal,
      role,
      readOnly,
      userRoot: userMode || userRoot,
      requireClean,
      requireBrief,
      requirementsHash,
      scope: scoped,
      deny,
      gates,
      maxFiles: Number(args.one("max-files", config.defaults?.maxFiles ?? 12)),
      maxWrites: Number(args.one("max-writes", config.defaults?.maxWrites ?? 120)),
      verify,
      checkSurface,
    });
    if (attestation) contract.attestation = true;
    if (sessionId) contract.session_id = sessionId;
    // A session contract never takes the CLI fallback from a live manual
    // contract, at a user root or a repo root. The manual stays current; the
    // session resolves its own run by id.
    const manualLive = fresh.live.some((run) => !String(run.session_id ?? "").trim());
    saveContract(root, contract, { pointer: !(sessionId && manualLive) });
    return { contract, superseded: fresh.owned.map((run) => run.id) };
  });

  if (outcome.refusal) fail(outcome.refusal.join("\n"));
  const contract = outcome.contract;
  for (const id of outcome.superseded) out(`superseded: ${id} (abandoned)`);
  out(`run:     ${contract.id}`);
  if (sessionId) out(`session: ${sessionId}`);
  out(`root:    ${contract.root}`);
  out(`contract ${path.join(runDir(root, contract.id), "contract.json")}`);
  out(`scope:   ${contract.scope.join(", ") || "(none)"}`);
  if (isDeploy) out("deploy:  git push allowed from a clean tree; file writes denied");
  out(`budgets: ${contract.budgets.maxFiles} files, ${contract.budgets.maxWrites} writes`);
  if (contract.gates?.length) out(`gates:   ${contract.gates.map((g) => g.artifact).join(", ")}`);
  if (contract.requireClean) out("clean:   required (tracked changes must be committed)");
  if (contract.requireBrief) out(`brief:   ${BRIEF_FILE} (${shortHash(contract.requirementsHash)})`);
  out(
    `verify:  ${
      contract.attestation
        ? 'attestation (no command; record with: ratchet check --attest --by <who> --reason "...")'
        : contract.verify.map((v) => v.cmd).join(" && ") || "(none)"
    }`,
  );
  const nowLive = liveRuns(root);
  if (nowLive.length > 1) {
    out("");
    if (userRoot) {
      out(`note:    ${nowLive.length} live contracts in this user root; each session resolves its own.`);
      for (const run of nowLive) {
        out(`         ${run.id}  ${describeSession(run)}  ${run.goal}`);
      }
      out("         the manual contract stays the CLI fallback; a session uses --session.");
    } else {
      out(`note:    ${nowLive.length} live contracts now share this checkout; the git index and working tree are still shared.`);
      for (const run of nowLive) {
        out(`         ${run.id}  lead: ${leadSession(run) || "manual"}`);
      }
      if (sessionId) {
        const other = nowLive.find((run) => run.id !== contract.id);
        if (other) {
          out(`         if this session is a delegate of that lead, bind instead of starting:`);
          out(`         ratchet task bind --session ${sessionId} --run ${other.id}`);
        }
      }
      out("         use one worktree per lead when file overlap is possible.");
    }
  }
}

function normaliseEvent(raw) {
  if (raw && typeof raw.tool_name === "string") {
    return {
      harness: "claude",
      tool: raw.tool_name,
      input: raw.tool_input ?? {},
      cwd: raw.cwd,
      session_id: raw.session_id,
      agent: raw.agent_type ?? null,
    };
  }
  return {
    harness: raw?.harness ?? "unknown",
    tool: raw?.tool ?? "unknown",
    input: raw?.input ?? raw?.args ?? {},
    cwd: raw?.cwd,
    session_id: raw?.session_id ?? raw?.sessionID ?? null,
    agent: raw?.agent ?? null,
  };
}

function claudeDecision(decision) {
  if (decision.allow) return "";
  return JSON.stringify({
    hookSpecificOutput: {
      hookEventName: "PreToolUse",
      permissionDecision: "deny",
      permissionDecisionReason: `[ratchet] ${decision.reason}`,
    },
  });
}

function disabledPath(root) {
  return path.join(stateDir(root), "disabled.json");
}

/**
 * Resolve the root an event belongs to. A write follows its target, so a write
 * into another checkout resolves to that checkout's config or to no gate. Bash
 * and reads follow the workdir.
 */
function eventRoot(event) {
  const targets = toolKind(event.tool) === "write" ? writeTargets(event) : [];
  return rootForEvent(event, targets, {
    isLive: (root) => Boolean(loadRunForSession(root, event.session_id)),
  });
}

/**
 * The root whose gate applies, or null when the target is another checkout
 * with no config. Non-tool events still need a root for routing, so they keep
 * the nearest-root fallback.
 */
function gateRoot(event) {
  const root = eventRoot(event);
  if (root) return root;
  return toolKind(event.tool) === "write" ? null : findRoot(event.cwd || process.cwd());
}

/** No config governs this target: it is outside ratchet's jurisdiction. */
function noGateDecision() {
  return {
    allow: true,
    reason: "no .ratchet/config.json governs this target",
    paths: [],
    op: "other",
    runId: null,
  };
}

function disabledState(root) {
  const state = readJson(disabledPath(root), null);
  return state?.disabled ? state : null;
}

function guardFor(root, event) {
  const disabled = disabledState(root);
  return disabled
    ? {
        allow: true,
        reason: `ratchet disabled: ${disabled.reason}`,
        paths: [],
        op: "other",
        runId: loadRun(root)?.id ?? null,
        disabled: true,
      }
    : decide(root, event);
}

function commandGuard(args) {
  const raw = fs.readFileSync(0, "utf8").trim();
  if (!raw) fail("guard expects a JSON event on stdin");
  let parsed;
  try {
    parsed = JSON.parse(raw);
  } catch {
    fail("guard: stdin is not valid JSON");
  }
  const event = normaliseEvent(parsed);
  const root = gateRoot(event);
  if (!root) {
    out(JSON.stringify(noGateDecision()));
    process.exit(0);
  }
  const decision = guardFor(root, event);
  record(root, event, decision);

  const format = String(args.one("format", "default"));
  if (format === "claude") {
    const text = claudeDecision(decision);
    if (text) out(text);
    process.exit(0);
  }
  if (format === "json") {
    out(JSON.stringify(decision));
    process.exit(0);
  }
  out(JSON.stringify(decision));
  if (!decision.allow) {
    process.stderr.write(`[ratchet] ${decision.reason}\n`);
    process.exit(2);
  }
}

function commandPreCommit(args) {
  const root = findRoot(process.cwd());
  const report = preCommitReport(root, {
    timeoutMs: Number(args.one("timeout", 120000)),
    session: flagValue(args, "session"),
  });
  if (report.skipped) {
    out(`pre-commit: ${report.skipped}`);
    return;
  }
  out(`staged: ${report.staged.length} file(s)`);
  if (!report.contract) {
    out("WARN  no active contract: staged paths are not checked against scope");
  }
  if (report.guard?.length) {
    out("FAIL  guard state is staged:");
    for (const p of report.guard) out(`  ${p}`);
  }
  if (report.outside?.length) {
    out(
      `FAIL  ${report.outside.length} staged path(s) outside scope [${(report.contract?.scope ?? []).join(", ")}]:`,
    );
    for (const p of report.outside.slice(0, 20)) out(`  ${p}`);
  }
  if (report.error) out(`FAIL  ${report.error}`);

  if (report.checks) {
    for (const r of report.checks.results) {
      out(`${r.status === 0 ? "PASS" : "FAIL"}  ${r.id}  (${(r.durationMs / 1000).toFixed(1)}s)`);
      if (r.status !== 0) {
        if (r.failure) out(r.failure);
        else if (r.stdout) out(r.stdout.split("\n").slice(-20).join("\n"));
        if (r.stderr) out(r.stderr.split("\n").slice(-20).join("\n"));
      }
    }
    if (report.checks.empty) out("FAIL  no checks ran");
  }

  if (!report.ok) {
    out("");
    if (report.guard?.length) {
      out("Unstage runtime state: git restore --staged <path>");
    }
    if (report.outside?.length) {
      out("Stage only paths in the live contract, or start a contract that includes them.");
    }
    process.exit(1);
  }
  out("pre-commit: pass");
}

function commandHook(args) {
  if (args.positional[0] === "pre-commit") {
    commandPreCommit(args);
    return;
  }
  const raw = fs.readFileSync(0, "utf8").trim();
  if (!raw) fail("hook expects a JSON event on stdin");
  let parsed;
  try {
    parsed = JSON.parse(raw);
  } catch {
    fail("hook: stdin is not valid JSON");
  }
  let event;
  try {
    event = parseEvent(parsed);
  } catch (err) {
    if (err instanceof EventError) fail("hook: " + err.message, 2);
    throw err;
  }

  const root = gateRoot(event);
  if (!root) {
    out(JSON.stringify(event.type === "tool.after" ? { continue: true, context: null } : noGateDecision()));
    return;
  }
  let decision;
  if (event.type === "prompt.submit") {
    const routed = routePrompt(root, event);
    // A refused route has no contract to brief, but the session still needs
    // the reason and the command that fixes it before its first write.
    decision = {
      context: routed.contract ? briefText(root, routed.contract) : routed.hint ?? routed.notice ?? null,
      run: routed.contract?.id ?? null,
      created: routed.created,
    };
    appendEvent(root, event, decision);
  } else if (event.type === "tool.before" || event.type === "delegate.before") {
    // One policy entry, one recorder: a delegate row sits next to tool rows in
    // the run's events.jsonl and reaches report and evidence the same way.
    decision = guardFor(root, event);
    record(root, event, decision);
  } else if (event.type === "tool.after") {
    appendEvent(root, event, { continue: true, context: null });
    const post = runPostChecks(root, event, loadConfig(root));
    decision = { continue: true, context: post.context };
  } else {
    decision = evaluateStop(root, event);
    appendEvent(root, event, decision);
  }

  out(JSON.stringify(decision));
  if (decision.allow === false) {
    process.stderr.write(`[ratchet] ${decision.reason}\n`);
    process.exit(2);
  }
}

function printArchitecture(architecture) {
  if (!architecture) return;
  out(`ARCH  ${architecture.files} file(s), ${architecture.violations.length} violation(s)`);
  for (const violation of architecture.violations) {
    out(`FAIL  ${violation.rule}  ${violation.from} -> ${violation.to}  (${violation.reason})`);
  }
  if (!architecture.ok) {
    out(
      "next: fix the import, or update architecture rules in .ratchet/config.json; then run: ratchet check",
    );
  }
}

function commandCheck(args) {
  const root = findRoot(process.cwd());
  const config = requireConfig(root);
  const sessionId = flagValue(args, "session");
  const attestRequested = args.has("attest");
  const by = flagValue(args, "by");
  const why = flagValue(args, "reason");
  const contract = contractForSession(root, sessionId);
  if (!contract && !sessionId) {
    const current = sessionBoundCurrent(root);
    if (current) fail(sessionBoundMessage(current));
  }
  if (!attestRequested && (by || why)) {
    fail(
      [
        "REFUSED: --by and --reason belong to an attested check.",
        "Add --attest, or run this contract's commands with plain: ratchet check",
      ].join("\n"),
    );
  }
  if (contract) {
    const dirty = cleanViolation(root, contract);
    if (dirty) fail(dirty);
    assertBriefIntact(root, contract);
  }
  if (contract?.checksLock) {
    const changes = diffCheckSurface(contract.checksLock, computeCheckSurface(root, contract.verify));
    if (changes.length) fail(`check surface changed: ${changes.join(", ")}. If the change is intended, run: ratchet amend --reason "..."`);
  }

  if (attestRequested) {
    if (!contract) {
      fail(
        [
          "REFUSED: an attestation belongs to a task contract.",
          'Start one first: ratchet task start --attest --role coder --goal "..." --scope "docs/**"',
        ].join("\n"),
      );
    }
    if (!contract.attestation) {
      const commandBacked = (contract.verify ?? []).length > 0;
      fail(
        [
          `REFUSED: ${contract.id} did not declare an attested check.`,
          commandBacked
            ? "It is command-backed; an attestation cannot replace a runnable check. Run: ratchet check"
            : "Attestation is a contract-level declaration; start the contract with --attest.",
          "The command must still run. Attestation is only for a contract that declared it at task start.",
        ].join("\n"),
      );
    }
    if ((contract.verify ?? []).length) {
      fail(
        [
          `REFUSED: ${contract.id} carries ${contract.verify.length} verify command(s).`,
          "A command that could fail must still be run; an attestation cannot stand in for it.",
          "Run: ratchet check",
        ].join("\n"),
      );
    }
    if (!by) {
      fail('REFUSED: --attest needs --by <who>. Example: ratchet check --attest --by "Ada" --reason "reviewed the design"');
    }
    if (!why) {
      fail('REFUSED: --attest needs --reason "...". Say what was reviewed and why no command can judge it.');
    }

    const at = new Date().toISOString();
    const head = headCommit(root);
    const tree = treeDigest(root);
    const architecture = config.architecture ? architectureCheck(root, config) : null;
    printArchitecture(architecture);
    const report = {
      ok: architecture?.ok ?? true,
      kind: "attestation",
      empty: true,
      ranAt: at,
      // An attestation names its head in its own record. It never fills the
      // command check's HEAD proof, so it cannot authorize a push.
      head: null,
      results: [],
      attestation: {
        by,
        reason: why,
        at,
        head,
        tree,
        session: sessionId ?? contract.session_id ?? null,
      },
    };
    saveChecks(root, contract.id, report);
    out(`${report.ok ? "ATTESTED" : "ATTEST FAILED"}  ${contract.id}`);
    out(`by:       ${by}`);
    out(`head:     ${head ?? "(no git head)"}`);
    out(`reason:   ${why}`);
    out("note:     this is an attestation, not a command result; no verify command ran");
    if (!report.ok) out("next:     fix the architecture boundary, then re-record: ratchet check --attest ...");
    process.exit(report.ok ? 0 : 1);
  }

  if (contract?.attestation) {
    fail(
      [
        `REFUSED: ${contract.id} checks by attestation, so no command runs.`,
        'Record the attestation: ratchet check --attest --by <who> --reason "..."',
      ].join("\n"),
    );
  }

  const checks = contract?.verify.length ? contract.verify : config.checks ?? [];
  if (!checks.length) fail("No checks configured. Add them to .ratchet/config.json or pass --verify at task start.");
  const report = runChecks(root, checks, { timeoutMs: Number(args.one("timeout", 120000)) });
  // A coder contract may push only the commit this check certified. The tree
  // digest covers uncommitted work the commit does not name.
  report.head = headCommit(root);
  report.tree = treeDigest(root);
  if (contract) saveChecks(root, contract.id, report);
  else writeJson(path.join(stateDir(root), "last-check.json"), report);
  for (const r of report.results) {
    out(`${r.status === 0 ? "PASS" : "FAIL"}  ${r.id}  (${(r.durationMs / 1000).toFixed(1)}s)`);
    if (r.status !== 0) {
      if (r.failure) {
        out(r.failure);
      } else if (r.stdout) {
        out(r.stdout.split("\n").slice(-20).join("\n"));
      }
      if (r.stderr) out(r.stderr.split("\n").slice(-20).join("\n"));
    }
  }
  if (report.empty) out("no checks ran");
  // Boundary check, after the repo's own commands. A config without
  // `architecture` is a no-op, so existing repos see no change.
  const architecture = config.architecture ? architectureCheck(root, config) : null;
  printArchitecture(architecture);
  process.exit(report.ok && (architecture?.ok ?? true) ? 0 : 1);
}

function gitFacts(root) {
  const head = spawnSync("git", ["rev-parse", "HEAD"], { cwd: root, encoding: "utf8" });
  const status = spawnSync("git", ["status", "--porcelain"], { cwd: root, encoding: "utf8" });
  const diff = spawnSync("git", ["diff", "--stat"], { cwd: root, encoding: "utf8" });
  return {
    head: head.status === 0 ? head.stdout.trim() : null,
    dirty: status.status === 0 ? Boolean(status.stdout.trim()) : null,
    changed: status.status === 0 ? status.stdout.trim().split("\n").filter(Boolean).length : null,
    diffStat: diff.status === 0 ? diff.stdout.trim() : null,
  };
}

/**
 * A digest of the working tree a check actually saw: every changed or untracked
 * path plus its bytes. HEAD alone cannot prove this, because a write or merge
 * can leave HEAD unchanged or move it after the check. Ratchet's own state is
 * excluded: saving the check result must not change the tree it certifies.
 */
function treeDigest(root) {
  const status = spawnSync("git", ["status", "--porcelain", "-z", "--untracked-files=all"], {
    cwd: root,
    encoding: "utf8",
  });
  if (status.status !== 0) return null;
  const hash = crypto.createHash("sha256");
  const parts = String(status.stdout || "").split("\0");
  for (let i = 0; i < parts.length; i++) {
    const entry = parts[i];
    if (!entry || entry.length < 4) continue;
    const code = entry.slice(0, 2);
    const p = entry.slice(3);
    // Rename/copy entries carry the original path in the next field.
    if (code.startsWith("R") || code.startsWith("C")) i += 1;
    if (!p || p.startsWith(".ratchet/") || isScratchPath(p)) continue;
    hash.update(code);
    hash.update("\0");
    hash.update(p);
    hash.update("\0");
    try {
      hash.update(fs.readFileSync(path.join(root, p)));
    } catch {
      hash.update("<missing>");
    }
    hash.update("\0");
  }
  return hash.digest("hex");
}

/**
 * `done` certifies a tree, so the stored evidence has to name the HEAD and the
 * working tree it covered. A later commit, merge, or write leaves that record
 * stale; ask for a fresh check instead of certifying a tree no command saw.
 * A non-git root has no HEAD: the observation audit is its tree record.
 */
function assertCheckCoverage(root, contract, checks) {
  const head = headCommit(root);
  const tree = treeDigest(root);
  // A non-git root has neither a head nor a tree. Its record is the
  // observation audit, as it was before head/tree tracking.
  if (!head && tree === null) return;
  const attested = isAttestationReport(checks);
  const recordedHead = attested ? checks.attestation?.head : checks.head;
  const recordedTree = attested ? checks.attestation?.tree : checks.tree;
  const label = attested ? "attestation" : "check";
  const rerun = attested
    ? 'Record the attestation again: ratchet check --attest --by <who> --reason "..."'
    : "Run: ratchet check";
  if (!recordedTree || (head && !recordedHead)) {
    fail(
      [
        head
          ? `REFUSED: ${contract.id} has ${label} evidence from before head/tree tracking; it cannot certify HEAD ${shortHash(head)}.`
          : `REFUSED: ${contract.id} has ${label} evidence from before tree tracking; it cannot certify this tree.`,
        rerun,
      ].join("\n"),
    );
  }
  if (head && recordedHead !== head) {
    fail(
      [
        `REFUSED: the last ${label} ran on ${shortHash(recordedHead)}, HEAD is ${shortHash(head)}.`,
        "The final commit is not covered by that evidence.",
        rerun,
      ].join("\n"),
    );
  }
  if (!tree) {
    fail(
      [
        `REFUSED: the ${label} recorded a tree, but git cannot report the working tree now.`,
        "Fix the checkout, then retry.",
      ].join("\n"),
    );
  }
  if (recordedTree !== tree) {
    fail(
      [
        `REFUSED: the working tree changed after the ${label} (tree ${shortHash(recordedTree)}, now ${shortHash(tree)}).`,
        "The evidence covers the tree the check saw, not the files as they are now.",
        rerun,
      ].join("\n"),
    );
  }
}

function resultFor(root, contract, checks, extra = {}) {
  const state = loadState(root, contract.id);
  return {
    version: 1,
    id: contract.id,
    goal: contract.goal,
    role: contract.role,
    verdict: checks?.ok ? "done" : "failed",
    finishedAt: new Date().toISOString(),
    counts: { files: state.files.size, writes: state.writes },
    observed: { events: readJsonl(eventsPath(root, contract.id)).length, writes: state.writes },
    amendments: (contract.checkAmendments ?? []).map((a) => ({ at: a.at, reason: a.reason, changes: a.changes })),
    budgetAmendments: (contract.budgetAmendments ?? []).map((a) => ({
      at: a.at,
      reason: a.reason,
      from: a.from,
      to: a.to,
    })),
    scopeAmendments: (contract.scopeAmendments ?? []).map((a) => ({
      at: a.at,
      reason: a.reason,
      added: a.added,
      from: a.from,
      to: a.to,
    })),
    approvals: (contract.approvals ?? []).map((a) => ({ rule: a.rule, reason: a.reason, at: a.at })),
    checks: checks
      ? {
          ok: checks.ok,
          ranAt: checks.ranAt,
          empty: Boolean(checks.empty),
          head: checks.head ?? null,
          tree: checks.tree ?? null,
          ...(isAttestationReport(checks)
            ? { kind: "attestation", attestation: checks.attestation }
            : {}),
          results: (checks.results ?? []).map((r) => ({ id: r.id, status: r.status, durationMs: r.durationMs })),
        }
      : null,
    git: gitFacts(root),
    ...extra,
  };
}

/**
 * Paths a human or agent already accepted through `ratchet amend`. An amended
 * check file is accounted for on the record even when the guard did not see the
 * edit (a human touched it, or the test harness wrote it directly).
 */
function amendedPaths(contract) {
  const out = new Set();
  for (const amendment of contract.checkAmendments ?? []) {
    for (const change of amendment.changes ?? []) {
      const match = /^(?:changed|removed) check file: (.+)$/.exec(String(change));
      if (match) out.add(match[1]);
    }
  }
  return out;
}

function commandDone(args) {
  const root = findRoot(process.cwd());
  const sessionId = flagValue(args, "session");
  const contract = requireContract(root, sessionId);
  assertLeadOwner(contract, sessionId, "done");
  assertBriefIntact(root, contract);
  const dirty = cleanViolation(root, contract);
  if (dirty) fail(dirty);
  if (contract.checksLock) {
    const changes = diffCheckSurface(contract.checksLock, computeCheckSurface(root, contract.verify));
    if (changes.length) {
      fail(
        `REFUSED: check surface changed: ${changes.join(", ")}. ` +
          'If the change is intended (new tests, a stronger check), run: ratchet amend --reason "..."',
      );
    }
  }
  const storedChecks = readJson(checksPath(root, contract.id), null);
  const readOnlyResearch = contract.readOnly && !(contract.verify ?? []).length;
  const checks = storedChecks ?? (readOnlyResearch ? { ok: true, empty: true, ranAt: null, results: [] } : null);
  if (!checks) fail("REFUSED: no check evidence. Run: ratchet check");
  const attested = isAttestationReport(checks);
  if (!checks.ok) {
    fail(
      attested
        ? "REFUSED: the attested check failed its boundary check. Fix it, then run: ratchet check --attest --by <who> --reason \"...\""
        : "REFUSED: the last check run failed. Fix it, then run: ratchet check",
    );
  }
  if (attested) {
    // An attestation closes only the contract that declared it, and only when
    // no command exists to run. It can never close a command-backed contract.
    if (!contract.attestation) {
      const commandBacked = (contract.verify ?? []).length > 0;
      fail(
        [
          `REFUSED: ${contract.id} did not declare an attested check.`,
          commandBacked
            ? "It is command-backed; an attestation cannot close it. Run: ratchet check"
            : "An attestation cannot close a contract that did not declare one.",
        ].join("\n"),
      );
    }
    if ((contract.verify ?? []).length) {
      fail(
        [
          `REFUSED: ${contract.id} carries ${contract.verify.length} verify command(s).`,
          "A runnable command must still run; an attestation cannot stand in for it.",
          "Run: ratchet check",
        ].join("\n"),
      );
    }
    if (!checks.attestation?.by || !checks.attestation?.reason) {
      fail(
        [
          "REFUSED: the attestation is missing who or why.",
          'Record it again: ratchet check --attest --by <who> --reason "..."',
        ].join("\n"),
      );
    }
  } else if (contract.attestation) {
    fail(
      [
        `REFUSED: ${contract.id} declares an attested check; no command result can close it.`,
        'Record the attestation: ratchet check --attest --by <who> --reason "..."',
      ].join("\n"),
    );
  }

  // Git is the authority for what changed. A shell write the classifier never
  // saw, or one hidden inside an interpreter, still has to land in scope.
  const changed = taskChanges(root, contract);
  // A deploy contract has no write scope by construction. Its commit range is
  // the content being deployed, not edits that could fall outside a scope.
  const outside = contract.role === "deploy" ? [] : taskScopeViolations(root, contract);
  if (outside.length) {
    fail(
      [
        `REFUSED: ${outside.length} changed path(s) outside scope [${(contract.scope ?? []).join(", ")}]:`,
        ...outside.slice(0, 20).map((p) => `  ${p}`),
        "Commit or revert them, or start a contract that includes them.",
      ].join("\n"),
    );
  }

  // The evidence has to name the final tree. Scope is judged first so an
  // out-of-scope write keeps its more specific refusal; anything in scope that
  // moved after the check is still uncertified and needs a fresh run.
  if (storedChecks) assertCheckCoverage(root, contract, checks);

  // Evidence has to cover the tree, not just the check command. A non-git root
  // has no diff, so observation is the only audit; a contract that observed no
  // writes cannot certify work that happened outside it.
  const state = loadState(root, contract.id);
  const gitKnown = changedPaths(root) !== null;
  const amended = amendedPaths(contract);
  const meaningful = changed.filter((p) => !isScratchPath(p));
  // Every changed path needs a write the guard named, or an amendment. Bash
  // paths count here because a command that names its files (`perl -pi`,
  // `sed -i`, a redirect) is as observable as the write tool. A glob names the
  // set the shell expanded, so it covers its matches.
  const observedGlobs = [...state.observed].filter((p) => /[*?\[]/.test(p));
  const covered = (p) =>
    state.observed.has(p) || (observedGlobs.length > 0 && matchesAny(p, observedGlobs));
  const unobserved = meaningful.filter((p) => !covered(p) && !amended.has(p));
  const unresolved = [
    ...new Set(
      readJsonl(eventsPath(root, contract.id))
        .filter((e) => e.unresolved && e.command)
        .map((e) => String(e.command)),
    ),
  ].slice(-10);
  const unresolvedBlock = unresolved.length
    ? ["Scripts that can write without a resolved path:", ...unresolved.map((c) => `  ${c}`)]
    : [];
  let unobservedReason = null;
  // A deploy contract only ships commits; it cannot write files, and the clean
  // tree check already refused any uncommitted change. The merged paths are the
  // deploy's content, not unobserved edits.
  if (!contract.readOnly && contract.role !== "deploy") {
    if (!gitKnown && state.writes === 0) {
      fail(
        [
          `REFUSED: cannot audit ${root}: it is not a git repository and the guard observed 0 writes.`,
          ...unresolvedBlock,
          "Start the contract before editing so the guard records the write events,",
          "or use --read-only for a contract that changes nothing.",
        ].join("\n"),
      );
    }
    if (gitKnown && unobserved.length) {
      unobservedReason = flagValue(args, "allow-unobserved");
      if (!unobservedReason) {
        const lead = String(contract.session_id ?? "").trim();
        const acceptHint = `or accept them on the record: ratchet done${lead ? ` --session ${lead}` : ""} --allow-unobserved "why"`;
        if (state.writes === 0) {
          fail(
            [
              `REFUSED: git reports ${unobserved.length} changed path(s) but the guard observed 0 writes:`,
              ...unobserved.slice(0, 20).map((p) => `  ${p}`),
              ...unresolvedBlock,
              "These edits happened outside this contract. Start a contract that owns them, revert them,",
              acceptHint,
            ].join("\n"),
          );
        }
        fail(
          [
            `REFUSED: ${unobserved.length} changed path(s) were not observed by the guard:`,
            ...unobserved.slice(0, 20).map((p) => `  ${p}`),
            ...unresolvedBlock,
            "These edits happened outside this contract. Start a contract that owns them, revert them,",
            acceptHint,
          ].join("\n"),
        );
      }
    }
  }

  const browserState = auditBrowser(
    process.env.RATCHET_BROWSER_HOME || process.env.HOME || process.env.USERPROFILE,
  );
  if (browserState.stale.length || browserState.unmanaged.length) {
    fail(
      [
        "REFUSED: the browser railguard found work that outlived its owner.",
        ...browserState.stale.slice(0, 5).map((lease) => `  stale lease ${lease.id} profile=${lease.profile}`),
        ...browserState.unmanaged.slice(0, 5).map((browser) => `  unmanaged pid=${browser.pid} profile=${browser.profile}`),
        "Run: ratchet browser reap --dry-run, then ratchet browser reap",
      ].join("\n"),
    );
  }

  const result = resultFor(root, contract, checks, {
    verdict: "done",
    scopeAudit: { checkedAt: new Date().toISOString(), changed, outside },
    ...(unobservedReason
      ? {
          exceptions: [
            {
              kind: "unobserved-writes",
              at: new Date().toISOString(),
              reason: unobservedReason,
              paths: unobserved,
              ...(unresolved.length ? { unresolved } : {}),
            },
          ],
        }
      : {}),
    ...(contract.requireBrief
      ? {
          requirements: {
            file: BRIEF_FILE,
            hash: contract.requirementsHash,
            amendments: (contract.requirementsAmendments ?? []).map((entry) => ({
              at: entry.at,
              reason: entry.reason,
              from: entry.from,
              to: entry.to,
            })),
          },
        }
      : {}),
  });
  const amendments = contract.checkAmendments ?? [];
  const briefAmendments = contract.requirementsAmendments ?? [];
  const budgetAmendments = contract.budgetAmendments ?? [];
  const scopeAmendments = contract.scopeAmendments ?? [];
  const approvals = contract.approvals ?? [];
  writeJson(path.join(runDir(root, contract.id), "result.json"), result);
  clearCurrent(root, contract.id);
  out(`DONE  ${contract.id}`);
  out(`role:    ${contract.role}${contract.readOnly ? " (read-only)" : ""}`);
  out(`root:    ${contract.root ?? root}`);
  out(`scope:   ${(contract.scope ?? []).join(", ") || "(none)"}`);
  out(`files: ${result.counts.files}  writes: ${result.counts.writes}`);
  out(`verify:  ${verifyText(contract)}`);
  if (result.checks.attestation) {
    out(`checks:  none (attestation by ${result.checks.attestation.by}, not a command run)`);
    out(
      `attested: ${result.checks.attestation.head ?? "(no git head)"}  ${result.checks.attestation.reason}`,
    );
  } else {
    out(
      `checks: ${
        result.checks.results.length
          ? result.checks.results
              .map((r) => `${r.id}=${r.status === 0 ? "pass" : "fail"} (exit ${r.status})`)
              .join(" ")
          : "none (read-only)"
      }`,
    );
    if (storedChecks && result.checks.head) {
      out(`checked: ${shortHash(result.checks.head)}  (tree ${shortHash(result.checks.tree)})`);
    }
  }
  if (amendments.length) out(`amended: ${amendments.map((a) => a.reason).join("; ")}`);
  if (budgetAmendments.length) {
    out(`budgets amended: ${budgetAmendments.map((a) => a.reason).join("; ")}`);
  }
  if (scopeAmendments.length) {
    out(
      `rescoped: ${scopeAmendments
        .map((a) => `${a.reason} (added ${a.added.join(", ")})`)
        .join("; ")}`,
    );
  }
  if (briefAmendments.length) {
    out(`requirements amended: ${briefAmendments.map((a) => a.reason).join("; ")}`);
  }
  if (approvals.length) out(`approved: ${approvals.map((a) => `${a.rule} (${a.reason})`).join("; ")}`);
  if (gitKnown) {
    out(
      `changed: ${changed.length} path(s), all in scope (${changed.length - unobserved.length} observed, ${unobserved.length} unobserved)`,
    );
    for (const p of changed.slice(0, 10)) out(`  ${p}`);
    if (changed.length > 10) out(`  ... ${changed.length - 10} more`);
    if (unobservedReason) {
      out(`allowed: ${unobserved.length} unobserved path(s): ${unobservedReason}`);
      if (unresolved.length) {
        out("unresolved writes:");
        for (const command of unresolved) out(`  ${command}`);
      }
    }
  } else {
    out(`changed: ${state.files.size} observed path(s), all in scope (no git)`);
    for (const p of [...state.files].slice(0, 10)) out(`  ${p}`);
  }
  const remaining = liveRuns(root);
  if (remaining.length) {
    out(`released: ${contract.id}; ${remaining.length} other live contract(s) remain: ${remaining.map((c) => c.id).join(", ")}`);
    out("         act on one with --session <id>, or run each lead in its own worktree.");
  } else {
    out("released: no active contract. Start the next task with ratchet task start.");
  }
}

/**
 * Re-baseline a lock for the live contract, on the record. Tests written inside
 * a task legitimately change the check files, and a requirements brief can be
 * corrected; refusing forever forces a second contract and strands the first.
 * The amendment keeps the audit trail honest: what moved, why, and when.
 */
function commandAmend(args) {
  const root = findRoot(process.cwd());
  const sessionId = flagValue(args, "session");
  const contract = requireContract(root, sessionId);
  assertLeadOwner(contract, sessionId, "amend");
  const reason = String(args.one("reason", "")).trim();
  if (!reason) {
    fail(
      [
        'amend needs --reason "..." so the audit trail records why the lock moved.',
        'Check surface: ratchet amend --reason "..."',
        'Requirements brief: ratchet amend --brief --reason "..."',
      ].join("\n"),
    );
  }

  if (args.has("brief")) {
    if (!contract.requireBrief) {
      out("this contract does not lock a requirements brief: nothing to amend");
      return;
    }
    const brief = validateBrief(root);
    if (!brief.exists) {
      fail(
        [
          `no ${BRIEF_FILE} to amend. Restore it: git checkout -- .ratchet/requirements.md`,
          'or close the contract without claiming success: ratchet abandon --reason "..."',
        ].join("\n"),
      );
    }
    if (!brief.ok) {
      fail(
        [
          `brief is incomplete: ${brief.missing.join(", ")}`,
          "Fill those sections, then run: ratchet brief --check",
        ].join("\n"),
      );
    }
    if (brief.hash === contract.requirementsHash) {
      out("no requirements change: nothing to amend");
      return;
    }
    const amendment = {
      at: new Date().toISOString(),
      reason,
      from: contract.requirementsHash,
      to: brief.hash,
    };
    contract.requirementsHash = brief.hash;
    contract.requirementsAmendments = [...(contract.requirementsAmendments ?? []), amendment];
    saveContract(root, contract, { pointer: false });
    out(`AMENDED  ${contract.id}`);
    out(`  requirements: ${shortHash(amendment.from)} -> ${shortHash(amendment.to)}`);
    out(`lock: ${contract.requirementsAmendments.length} requirements amendment(s) recorded in the contract`);
    return;
  }

  if (!contract.checksLock) fail("this contract has no locked check surface to amend");

  const changes = diffCheckSurface(contract.checksLock, computeCheckSurface(root, contract.verify));
  if (!changes.length) {
    out("no check surface change: nothing to amend");
    return;
  }

  const amendment = {
    at: new Date().toISOString(),
    reason,
    changes,
    from: contract.checksLock.sha256 ?? null,
  };
  contract.checksLock = lockCheckSurface(root, contract.verify);
  amendment.to = contract.checksLock.sha256 ?? null;
  contract.checkAmendments = [...(contract.checkAmendments ?? []), amendment];
  saveContract(root, contract, { pointer: false });

  out(`AMENDED  ${contract.id}`);
  for (const change of changes) out(`  ${change}`);
  out(`lock: ${contract.checkAmendments.length} amendment(s) recorded in the contract`);
}

/**
 * Close a contract without claiming the work is done. Without this the only
 * exits from a live contract are done or overwriting the pointer.
 */
function commandAbandon(args) {
  const root = findRoot(process.cwd());
  const requested = String(args.one("run", "")).trim();
  const sessionId = flagValue(args, "session");
  const contract = requested ? loadRun(root, requested) : requireContract(root, sessionId);
  if (!contract) fail(`no run ${requested}`);
  if (!requested) assertLeadOwner(contract, sessionId, "abandon");
  const reason = String(args.one("reason", "")).trim();
  if (!reason) fail('abandon needs --reason "..." so the audit trail records why the contract was dropped');

  // A finished run can still own the pointer after a crash or a hand-edited
  // result. `status` tells the user to clear that with this exact command, so
  // it must work: closing is already done, and clearing the pointer is the
  // whole remaining effect. A finished run that is not current stays closed.
  if (runFinished(root, contract.id)) {
    if (!clearCurrent(root, contract.id)) fail(`run ${contract.id} is already closed`);
    out(`CLEARED  ${contract.id} (already closed)`);
    out("pointer: .ratchet/current cleared");
    const remaining = liveRuns(root);
    out(remaining.length ? `still live: ${remaining.map((run) => run.id).join(", ")}` : "released: no active contract.");
    return;
  }

  abandonLive(root, contract, reason);
  if (currentId(root) === contract.id) clearCurrent(root, contract.id);
  out(`ABANDONED  ${contract.id}`);
  out(`reason: ${reason}`);
  const remaining = liveRuns(root);
  if (remaining.length) {
    out(`still live: ${remaining.map((run) => run.id).join(", ")}`);
  } else {
    out("released: no active contract.");
  }
}

function commandApprove(args) {
  const root = findRoot(process.cwd());
  const sessionId = flagValue(args, "session");
  const contract = requireContract(root, sessionId);
  assertLeadOwner(contract, sessionId, "approve");
  const rule = String(args.one("rule", "")).trim();
  const reason = String(args.one("reason", "")).trim();
  const approvable = [...APPROVABLE_RULES, DELEGATE_RULE];
  if (!rule) fail(`approve needs --rule <${approvable.join("|")}>`);
  if (!approvable.includes(rule)) fail(`rule ${rule} cannot be approved. Approvable: ${approvable.join(", ")}`);
  if (!reason) fail('approve needs --reason "..." so the audit trail records who approved it');
  const approvals = contract.approvals ?? [];
  if (approvals.some((entry) => entry.rule === rule)) fail(`rule ${rule} is already approved for ${contract.id}`);
  contract.approvals = [...approvals, { rule, reason, at: new Date().toISOString() }];
  saveContract(root, contract, { pointer: false });
  out(`APPROVED  ${rule}`);
  out(`reason:    ${reason}`);
  out(`contract:  ${contract.id}`);
}

function contractForRun(root, args, command) {
  const config = requireConfig(root);
  // `run` creates a manual contract, so it keeps the single-contract rule.
  const live = liveRuns(root);
  if (live.length) {
    fail(
      [
        `${live.length} live contract(s) already own this checkout: ${live.map((c) => c.id).join(", ")}`,
        "finish each with: ratchet done --session <id>, or close one with: ratchet abandon --run <id> --reason \"...\"",
        "ratchet run starts a manual contract and cannot add a second boundary",
      ].join("\n"),
    );
  }
  const auto = config.auto ?? {};
  const goal = String(args.one("goal", command.join(" ")) || "run");
  const scope = args.all("scope").length
    ? splitGlobs(args.all("scope"))
    : Array.isArray(auto.scope)
      ? auto.scope
      : config.defaults?.scope ?? [];
  if (!scope.length) {
    fail(
      'run needs --scope, or auto.scope in .ratchet/config.json. Example: ratchet run --scope "src/**" --verify "npm test" -- <command...>',
    );
  }
  if (args.one("verify") === true) {
    fail('--verify needs a command. Example: ratchet run --scope "src/**" --verify "npm test" -- <command...>');
  }
  const verify = args.all("verify").length
    ? args.all("verify")
    : (config.checks ?? []).map((check) => check.cmd);
  const problem = verifyProblem(verify);
  if (problem) {
    fail(
      verifyRefusal(problem, {
        command: 'ratchet run --goal "..." --scope "src/**" --verify "npm test" -- <command...>',
      }),
    );
  }
  const requireClean = args.has("require-clean");
  if (requireClean) {
    const dirty = cleanViolation(root, { id: "a new run", requireClean: true });
    if (dirty) fail(dirty);
  }
  const contract = createContract(root, {
    goal,
    role: String(args.one("role", "coder")),
    requireClean,
    scope,
    deny: [...new Set([...splitGlobs(config.defaults?.deny ?? []), ...splitGlobs(auto.deny ?? [])])],
    gates: [...(config.gates ?? []), ...(auto.gates ?? [])],
    maxFiles: Number(args.one("max-files", auto.maxFiles ?? config.defaults?.maxFiles ?? 12)),
    maxWrites: Number(args.one("max-writes", auto.maxWrites ?? config.defaults?.maxWrites ?? 120)),
    verify,
    checkSurface: lockCheckSurface(root, verify),
  });
  saveContract(root, contract);
  return contract;
}

function commandRun(args) {
  const root = findRoot(process.cwd());
  const command = args.positional;
  if (!command.length) fail('run needs a command: ratchet run [flags] -- <command...>');

  const contract = contractForRun(root, args, command);
  const dir = runDir(root, contract.id);
  const briefFile = path.join(dir, "brief.md");
  writeText(briefFile, briefText(root, contract, { guarded: false }) + "\n");
  out(`run:     ${contract.id}`);
  out(`brief:   ${briefFile}`);
  out(`verify:  ${contract.verify.map((v) => v.cmd).join(" && ") || "(none)"}`);

  const started = Date.now();
  const child = spawnSync(command[0], command.slice(1), {
    cwd: root,
    // Windows resolves npm/npx/yarn through .cmd shims; without a shell the
    // spawn fails with ENOENT even though the command is on PATH.
    shell: process.platform === "win32",
    stdio: "inherit",
    env: {
      ...process.env,
      RATCHET: "1",
      RATCHET_RUN: contract.id,
      RATCHET_BRIEF: briefFile,
      RATCHET_CONTRACT: path.join(dir, "contract.json"),
    },
  });
  const commandStatus = child.status ?? 1;
  if (child.error) out(`command: fail (${child.error.message})`);

  const checks = runChecks(root, contract.verify, { timeoutMs: Number(args.one("timeout", 120000)) });
  saveChecks(root, contract.id, checks);
  const verdict = checks.empty ? "uncertified" : checks.ok ? "done" : "failed";
  const result = resultFor(root, contract, checks, {
    verdict,
    guard: "post-hoc",
    counts: { files: null, writes: null },
    command: command.join(" "),
    commandStatus,
    durationMs: Date.now() - started,
  });
  writeJson(path.join(dir, "result.json"), result);

  out(`command: ${commandStatus === 0 ? "pass" : `fail (${commandStatus})`}`);
  out(`checks:  ${checks.empty ? "none" : checks.ok ? "pass" : "fail"}`);
  out(`verdict: ${verdict}`);
  out(`result:  ${path.join(dir, "result.json")}`);
  process.exit(commandStatus === 0 && checks.ok ? 0 : 1);
}

async function commandBrowser(args) {
  const sub = args.positional[0] ?? "status";
  const home = process.env.RATCHET_BROWSER_HOME || process.env.HOME || process.env.USERPROFILE;
  const socket = browserSocketPath(home);

  if (sub === "status") {
    const result = await requestBrowser(socket, { op: "status" });
    if (args.has("json")) out(JSON.stringify({ socket, ...result }));
    else if (result.ok) out(`browser: ready pid=${result.pid} leases=${result.leases?.length ?? 0}`);
    else out(`browser: absent (${result.reason ?? "unknown"})`);
    return;
  }
  if (sub === "start") {
    const result = await ensureBrowser(home);
    if (args.has("json")) out(JSON.stringify(result));
    else if (result.ok) out(`browser: ready pid=${result.pid}${result.started ? " (started)" : ""}`);
    else fail(`browser: ${result.reason ?? "start failed"}`);
    return;
  }
  if (sub === "stop") {
    const result = await requestBrowser(socket, { op: "shutdown" });
    if (args.has("json")) out(JSON.stringify(result));
    else if (result.ok) out("browser: stopped");
    else out(`browser: ${result.reason ?? "not running"}`);
    return;
  }
  if (sub === "serve") {
    try {
      await startBrowserServer(home);
    } catch (error) {
      fail(`browser: ${error.message}`);
    }
    return;
  }
  if (sub === "acquire") {
    const ensured = await ensureBrowser(home);
    if (!ensured.ok) fail(`browser: ${ensured.reason ?? "start failed"}`);
    const ownerPid = Number(args.one("owner-pid", String(process.ppid)));
    const result = await requestBrowser(socket, {
      op: "lease",
      ownerPid,
      purpose: args.one("purpose", ""),
      ttlMs: Number(args.one("ttl-ms", 0)) || undefined,
    }, { timeoutMs: 30000 });
    if (!result.ok) fail(`browser: ${result.reason ?? "lease failed"}`);
    if (args.has("json")) out(JSON.stringify(result.lease));
    else {
      out(`lease: ${result.lease.id}`);
      out(`browser: ${result.lease.cdpUrl}`);
      out(`profile: ${result.lease.profile}`);
    }
    return;
  }
  if (sub === "release") {
    const id = args.positional[1];
    if (!id) fail("browser release needs a lease id");
    const result = await requestBrowser(socket, { op: "release", id }, { timeoutMs: 30000 });
    if (!result.ok) fail(`browser: ${result.reason ?? "release failed"}`);
    if (args.has("json")) out(JSON.stringify(result.reaped ?? result));
    else out("browser: released");
    return;
  }
  if (sub === "reap") {
    const result = await requestBrowser(socket, { op: "reap", dryRun: args.has("dry-run") }, { timeoutMs: 30000 });
    if (!result.ok) {
      out(`browser: ${result.reason ?? "not running"}`);
      return;
    }
    if (args.has("json")) out(JSON.stringify(result.reaped ?? []));
    else if (!result.reaped?.length) out("browser: nothing to reap");
    else for (const item of result.reaped) {
      out(`browser: ${item.reason} ${item.id}${item.profileDeleted === false ? " (profile kept)" : ""}`);
    }
    return;
  }
  if (sub === "audit") {
    const result = auditBrowser(home);
    if (args.has("json")) out(JSON.stringify(result));
    else if (!result.active.length && !result.stale.length && !result.unmanaged.length) out("browser: clean");
    else {
      for (const item of result.active) out(`browser: active lease ${item.id} profile=${item.profile}`);
      for (const item of result.stale) out(`browser: stale lease ${item.id} profile=${item.profile}`);
      for (const item of result.unmanaged) out(`browser: unmanaged pid=${item.pid} profile=${item.profile}`);
    }
    return;
  }
  if (sub === "run") {
    const command = args.positional.slice(1);
    if (command[0] === "--") command.shift();
    if (!command.length) fail("browser run needs a command: ratchet browser run -- <command...>");
    const ensured = await ensureBrowser(home);
    if (!ensured.ok) fail(`browser: ${ensured.reason ?? "start failed"}`);
    const result = await requestBrowser(socket, {
      op: "lease",
      ownerPid: process.pid,
      purpose: args.one("purpose", ""),
    }, { timeoutMs: 30000 });
    if (!result.ok) fail(`browser: ${result.reason ?? "lease failed"}`);
    const lease = result.lease;
    let argv = command;
    let shell = process.platform === "win32";
    if (process.platform === "darwin" && fs.existsSync(SEATBELT)) {
      try {
        const root = findRoot(process.cwd());
        const profile = buildProfile(root, loadRun(root), { home });
        argv = [SEATBELT, "-p", profile, ...command];
        shell = false;
      } catch {
        // Keep the command runnable; the close audit still catches a browser.
      }
    }
    const child = spawn(argv[0], argv.slice(1), {
      stdio: "inherit",
      shell,
      env: {
        ...process.env,
        BROWSER_CDP_URL: lease.cdpUrl,
        BROWSER_LEASE_ID: lease.id,
        BROWSER_PROFILE: lease.profile,
        RATCHET_BROWSER: "1",
      },
    });
    const heartbeat = setInterval(() => {
      void requestBrowser(socket, { op: "heartbeat", id: lease.id }).catch(() => {});
    }, 15000);
    const finish = async (code) => {
      clearInterval(heartbeat);
      await requestBrowser(socket, { op: "release", id: lease.id }, { timeoutMs: 30000 });
      process.exit(code ?? 1);
    };
    child.on("exit", (code, signal) => { void finish(signal ? 1 : code); });
    child.on("error", (error) => {
      process.stderr.write(`browser: ${error.message}\n`);
      void finish(1);
    });
    for (const signal of ["SIGINT", "SIGTERM", "SIGHUP"]) {
      process.once(signal, () => {
        try { child.kill(signal); } catch { /* already gone */ }
      });
    }
    return;
  }
  fail(`unknown browser command: ${sub}`);
}

/**
 * Run one command under the live contract's kernel write fence. This is the
 * manual door to the same profile the OpenCode adapter applies to bash calls:
 * useful for a one-off probe, a harness that cannot rewrite tool input, and the
 * test suite. It always fences; use `ratchet check` for the control plane.
 */
function commandSandbox(args) {
  const root = findRoot(process.cwd());
  const contract = requireContract(root);
  const command = args.positional;
  if (!command.length) fail("usage: ratchet sandbox -- <command...>");
  const detected = detectSandbox();
  if (!detected.backend) fail(`sandbox unavailable: ${detected.reason}`);

  const line = command.map((part) => shellQuote(part)).join(" ");
  const result = runSandboxed(line, {
    root,
    contract,
    cwd: process.cwd(),
    timeoutMs: Number(args.one("timeout", 0)) || undefined,
  });
  if (result.stdout) process.stdout.write(result.stdout);
  if (result.stderr) process.stderr.write(result.stderr);
  process.exit(result.status);
}

function commandAudit(args) {
  const root = findRoot(process.cwd());
  const report = auditRules(root);
  if (args.has("json")) {
    out(JSON.stringify(report, null, 2));
    process.exit(report.errors.length ? 1 : 0);
  }
  if (report.missing) {
    out(`no rules file at ${report.file}`);
    out("add rows: rule<TAB>layer<TAB>enforcer<TAB>proof");
    process.exit(0);
  }
  out(`rules: ${report.rows.length}`);
  for (const row of report.rows) {
    out(`  ${row.layer.padEnd(7)} ${row.rule}  <- ${row.enforcer || "(none)"}`);
  }
  for (const w of report.warnings) out(`WARN  ${w}`);
  for (const e of report.errors) out(`FAIL  ${e}`);
  process.exit(report.errors.length ? 1 : 0);
}

function adapterNoops(adapterPath, event) {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "ratchet-doctor-"));
  try {
    const result = spawnSync(process.execPath, [adapterPath], {
      input: JSON.stringify({ ...event, cwd: tmp }),
      encoding: "utf8",
      cwd: tmp,
    });
    return { ok: result.status === 0 && result.stdout.trim() === "", detail: (result.stderr || result.stdout || "").trim() };
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
}

function harnessChecks(repoRoot, requested, root) {
  const checks = [];
  const add = (name, ok, detail, hard = true) => checks.push({ name, ok, detail, hard });
  const home = process.env.HOME || process.env.USERPROFILE || os.homedir();

  if (requested.includes("codex")) {
    const dir = codexHome(home);
    const userHooks = path.join(dir, "hooks.json");
    const projectHooks = path.join(root, ".codex", "hooks.json");
    const hooksFile = findRatchetHooks(projectHooks).length ? projectHooks : userHooks;
    const found = findRatchetHooks(hooksFile);
    const expected = `${process.execPath} ${path.join(repoRoot, "adapters", "codex", "hook.mjs")}`;
    for (const spec of CODEX_HOOK_EVENTS) {
      const handlers = found.filter((hook) => hook.event === spec.event);
      add(
        `codex ${spec.event} hook`,
        handlers.length === 1,
        handlers.length ? hooksFile : `${handlers.length} handlers in ${hooksFile}`,
      );
      for (const hook of handlers) {
        add(`codex ${spec.event} command exact`, hook.handler.command === expected, hook.handler.command);
        const computed = hookTrustHash(hook.group, hook.handler, spec.event);
        const recorded = readTrustHash(dir, hook.key);
        add(
          `codex ${spec.event} trust hash`,
          recorded === computed,
          recorded ? `recorded ${recorded.slice(0, 20)}…` : "missing",
        );
      }
    }
    for (const payload of [
      { hook_event_name: "UserPromptSubmit", prompt: "doctor" },
      {
        hook_event_name: "PreToolUse",
        tool_name: "apply_patch",
        tool_input: { command: "*** Begin Patch\n*** Add File: x.txt\n+hi\n*** End Patch" },
      },
      {
        hook_event_name: "PostToolUse",
        tool_name: "apply_patch",
        tool_input: { command: "*** Begin Patch\n*** Add File: x.txt\n+hi\n*** End Patch" },
        tool_response: { success: true },
      },
      { hook_event_name: "Stop" },
    ]) {
      const noop = adapterNoops(path.join(repoRoot, "adapters", "codex", "hook.mjs"), {
        session_id: "doctor",
        ...payload,
      });
      add(`codex ${payload.hook_event_name} no-op`, noop.ok, noop.detail || "silent outside a contract");
    }
  }

  if (requested.includes("claude")) {
    const dir = process.env.CLAUDE_CONFIG_DIR || path.join(home, ".claude");
    const settingsFile = path.join(dir, "settings.json");
    const settings = readJson(settingsFile, null);
    const expected = `${process.execPath} ${path.join(repoRoot, "adapters", "claude", "hook.mjs")}`;
    for (const spec of CLAUDE_HOOK_EVENTS) {
      const list = Array.isArray(settings?.hooks?.[spec.event]) ? settings.hooks[spec.event] : [];
      const handler = list
        .filter((entry) => Array.isArray(entry?.hooks))
        .flatMap((entry) => entry.hooks)
        .find((h) => typeof h?.command === "string" && h.command.includes("ratchet"));
      add(`claude ${spec.event} hook`, Boolean(handler), settingsFile);
      if (handler) add(`claude ${spec.event} command exact`, handler.command === expected, handler.command);
    }
    for (const event of [
      { hook_event_name: "UserPromptSubmit", prompt: "doctor" },
      { hook_event_name: "PreToolUse", tool_name: "Write", tool_input: { file_path: "x.txt" } },
      { hook_event_name: "PostToolUse", tool_name: "Write", tool_input: { file_path: "x.txt" }, tool_response: {} },
      { hook_event_name: "Stop" },
    ]) {
      const noop = adapterNoops(path.join(repoRoot, "adapters", "claude", "hook.mjs"), {
        session_id: "doctor",
        ...event,
      });
      add(`claude ${event.hook_event_name} no-op`, noop.ok, noop.detail || "silent outside a contract");
    }
  }

  if (requested.includes("dsh")) {
    const paths = dshPaths(home);
    const pluginExists = fs.existsSync(paths.plugin);
    const patchRaw = fs.existsSync(paths.patch) ? readText(paths.patch, "") : "";
    // The patch stores the plugin as a JSON string, so a Windows path is
    // escaped there. Match the stored form first, then the plain path for a
    // hand-written row.
    const pluginRef = JSON.stringify(paths.plugin);
    const entryPresent =
      patchRaw.includes(DSH_PATCH_START) &&
      patchRaw.includes(DSH_PATCH_ID) &&
      (patchRaw.includes(pluginRef) || patchRaw.includes(paths.plugin));
    add("dsh plugin file", pluginExists, paths.plugin);
    add("dsh home patch entry", entryPresent, paths.patch);
    if (pluginExists) {
      add(
        "dsh plugin current",
        isCurrentAdapter(paths.plugin, repoRoot, "dsh"),
        isCurrentAdapter(paths.plugin, repoRoot, "dsh")
          ? paths.plugin
          : `STALE ${paths.plugin}: run ratchet install --harness dsh --user --yes`,
      );
      const url = pathToFileURL(paths.plugin).href;
      const probe = spawnSync(
        process.execPath,
        [
          "-e",
          `import(${JSON.stringify(url)}).then((m) => { if (m.name !== "ratchet" || !Array.isArray(m.inject) || typeof m.apply !== "function") process.exit(1) }).catch((error) => { console.error(error.message); process.exit(1) })`,
        ],
        { encoding: "utf8" },
      );
      add("dsh plugin module", probe.status === 0, (probe.stderr || "").trim() || "exports name, inject, apply");
    }
  }

  return checks;
}

function commandDoctor(args) {
  const root = findRoot(process.cwd());
  const checks = [];
  const add = (name, ok, detail = "", hard = false) => checks.push({ name, ok, detail, hard });
  add("git repo", fs.existsSync(path.join(root, ".git")), root, true);
  add(".ratchet/config.json", fs.existsSync(configPath(root)), configPath(root), true);
  const config = loadConfig(root);
  add("config version", config?.version === 1, String(config?.version ?? "missing"), true);
  add("checks configured", Boolean(config?.checks?.length), `${config?.checks?.length ?? 0}`, true);
  const contract = loadRun(root);
  add("active contract", Boolean(contract), contract?.id ?? "none");
  const sandbox = detectSandbox();
  add(
    "sandbox",
    Boolean(sandbox.backend),
    sandbox.backend ? `${sandbox.backend} (${sandbox.bin})` : sandbox.reason,
    Boolean(config?.sandbox?.required && !sandbox.backend),
  );
  // An installed adapter copy is what actually applies the rewrite. A
  // pre-sandbox copy silently ignores the command, so name it instead of
  // claiming enforcement.
  if (config?.sandbox?.enabled) {
    const adapters = (detectAdapters(root).get("opencode") ?? []).map((item) => item.path);
    const rewrite = adapters.some((file) => readText(file, "").includes("sandbox"));
    add(
      "sandbox adapter rewrite",
      rewrite,
      adapters.length
        ? rewrite
          ? adapters.join(", ")
          : `installed adapter predates the sandbox: ${adapters.join(", ")}; reinstall it`
        : "no OpenCode adapter found",
      Boolean(config.sandbox.required && !rewrite),
    );
  }
  add("rules.tsv", fs.existsSync(path.join(stateDir(root), "rules.tsv")), path.join(stateDir(root), "rules.tsv"));
  const disabled = disabledState(root);
  add("ratchet enabled", !disabled, disabled ? `DISABLED: ${disabled.reason}` : "enabled");
  const manifest = loadManifest(root);
  for (const [name, record] of Object.entries(manifest.installed)) {
    const paths = record.paths ?? [];
    const ok = paths.length > 0 && paths.every((p) => fs.lstatSync(p, { throwIfNoEntry: false }));
    add(`${LABEL[name] ?? name} adapter`, ok, `${record.scope}: ${paths.join(", ")}`);
  }
  const copies = adapterCopies(root, manifest);
  if (copies.length) {
    const packageRoot = path.join(import.meta.dirname, "..");
    const stale = copies.filter((copy) => !isCurrentAdapter(copy.path, packageRoot, copy.name));
    add(
      "adapter current",
      stale.length === 0,
      stale.length
        ? stale
            .map((copy) => `STALE ${copy.path}: run ratchet install --harness ${copy.name} --${copy.scope}`)
            .join("; ")
        : copies.map((copy) => copy.path).join(", "),
    );
  }
  const requested = args
    .all("harness")
    .flatMap((value) => String(value).split(","))
    .map((value) => value.trim())
    .filter(Boolean);
  if (requested.includes("all")) requested.push("codex", "claude", "dsh");
  if (requested.length) checks.push(...harnessChecks(path.join(import.meta.dirname, ".."), requested, root));
  // Capability is a different fact from evidence: a harness whose hook cannot
  // rewrite a bash command keeps the fence advisory even when the backend exists.
  const fenceNames = (requested.length ? requested : Object.keys(manifest.installed ?? {}))
    .filter((name) => ORDER.includes(name));
  if (fenceNames.length) {
    out(`fence: ${fenceNames.map((name) => `${name} ${fenceCapability(name)}`).join(", ")}`);
  }
  for (const c of checks) out(`${c.ok ? "PASS" : c.hard ? "FAIL" : "WARN"}  ${c.name}  ${c.detail}`);
  process.exit(checks.some((c) => c.hard && !c.ok) ? 1 : 0);
}

function installContext(root, args) {
  return {
    root,
    repoRoot: path.join(import.meta.dirname, ".."),
    home: process.env.HOME || process.env.USERPROFILE || os.homedir(),
    scope: args.has("user") || args.has("global") ? "user" : "project",
    force: args.has("force"),
    dryRun: args.has("dry-run"),
    actions: [],
    warnings: [],
  };
}

/** Manifest scope entries, including the single-scope schema. */
function scopesOf(record) {
  if (record?.scopes && typeof record.scopes === "object") return record.scopes;
  if (record?.scope && Array.isArray(record.paths)) {
    return { [record.scope]: { paths: record.paths, at: record.at ?? null } };
  }
  return {};
}

/**
 * Every installed adapter copy, from the manifest and from disk. Skills and
 * settings files are excluded: only byte-copied adapters can be compared to the
 * bundled file.
 */
function adapterCopies(root, manifest) {
  const byPath = new Map();
  const add = (name, scope, file) => {
    if (!file || !fs.existsSync(file)) return;
    const key = name === "t3" ? "opencode" : name;
    if (key !== "opencode" && key !== "pi" && key !== "dsh") return;
    const base = path.basename(file);
    if (key === "opencode" && base !== "ratchet.js") return;
    if (key === "pi" && base !== "ratchet.ts") return;
    if (key === "dsh" && base !== "ratchet.mjs") return;
    if (!byPath.has(file)) byPath.set(file, { name: key, scope, path: file });
  };
  for (const [name, record] of Object.entries(manifest.installed ?? {})) {
    for (const [scope, value] of Object.entries(scopesOf(record))) {
      for (const file of value.paths ?? []) add(name, scope, file);
    }
  }
  for (const [name, list] of detectAdapters(root)) {
    for (const item of list) add(name, item.scope, item.path);
  }
  return [...byPath.values()];
}

function installGitHook(root, ctx) {
  if (!fs.existsSync(path.join(root, ".git"))) return;
  const src = path.join(ctx.repoRoot, "adapters", "git", "pre-commit");
  const dest = path.join(root, ".git", "hooks", "pre-commit");
  if (fs.existsSync(dest) && !readText(dest, "").includes("ratchet") && !ctx.force) {
    ctx.warnings.push(`git: ${dest} exists and is not ours; use --force to replace`);
    return;
  }
  const content = readText(src, "");
  if (fs.existsSync(dest) && readText(dest, "") === content) {
    ctx.actions.push(`unchanged ${dest}`);
    return;
  }
  ctx.actions.push(`${fs.existsSync(dest) ? "update" : "create"} ${dest}`);
  if (!ctx.dryRun) {
    ensureDir(path.dirname(dest));
    fs.copyFileSync(src, dest);
    fs.chmodSync(dest, 0o755);
  }
}

async function selectHarnesses(args, detected) {
  const explicit = args
    .all("harness")
    .flatMap((v) => String(v).split(","))
    .map((s) => s.trim())
    .filter(Boolean);
  if (explicit.length) return explicit;

  const available = ORDER.filter((h) => detected[h]);
  if (args.has("all") || args.has("yes") || !process.stdin.isTTY) return available;

  const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
  const answer = (
    await rl.question(`Detected: ${available.join(", ") || "none"}\nInstall for [all/${ORDER.join(",")}] (all): `)
  ).trim();
  rl.close();
  if (!answer || answer === "all") return available;
  return answer.split(",").map((s) => s.trim()).filter(Boolean);
}

function linkCli(ctx) {
  const binDir = path.join(ctx.home, ".local", "bin");
  const link = path.join(binDir, "ratchet");
  const cli = path.join(ctx.repoRoot, "bin", "ratchet.mjs");
  if (fs.existsSync(link)) {
    if (fs.lstatSync(link).isSymbolicLink() && fs.readlinkSync(link) === cli) {
      ctx.actions.push(`unchanged ${link}`);
    } else {
      ctx.warnings.push(`${link} exists and is not the Ratchet CLI; add ${binDir} to PATH or set RATCHET_BIN`);
    }
    return;
  }
  ensureDir(binDir);
  if (!ctx.dryRun) fs.symlinkSync(cli, link);
  ctx.actions.push(`link ${link}`);
}

async function commandInstall(args) {
  const root = findRoot(process.cwd());
  if (!fs.existsSync(configPath(root))) fail("No .ratchet/config.json. Run: ratchet init");
  const detected = detectHarnesses();
  const names = [...new Set(await selectHarnesses(args, detected))];
  if (!names.length) fail(`No harness detected. Pass --harness ${ORDER.join("|")}.`);

  const ctx = installContext(root, args);
  const manifest = loadManifest(root);
  const explicit = args.has("user") || args.has("global") || args.has("project");
  const summary = [];
  let anyProject = false;
  let anyUser = false;

  for (const name of names) {
    if (!ORDER.includes(name)) fail(`unknown harness: ${name}`);
    if (name === "dsh" && explicit && ctx.scope === "project") {
      fail("dsh installs once at user scope so every DSH profile and T3 Code harness gets the hook. Run: ratchet install --harness dsh --user --yes");
    }
    // No scope flag means "converge what is already there". A harness with a
    // user copy and a project copy must not be left half-updated: the host
    // loads both, so whichever file is older shadows the fix.
    const detected = explicit ? [] : detectedScopes(name, root, ctx.home);
    const defaultScope = name === "dsh" ? "user" : "project";
    const scopes = explicit
      ? [name === "dsh" ? "user" : ctx.scope]
      : detected.length
        ? detected
        : [defaultScope];
    const byScope = { ...scopesOf(manifest.installed[name]) };
    const local = { ...ctx, actions: [], warnings: [] };
    for (const scope of scopes) {
      const scoped = { ...local, scope, actions: [], warnings: [] };
      const paths = installHarness(name, scoped);
      byScope[scope] = { paths, at: new Date().toISOString() };
      local.actions.push(...scoped.actions);
      local.warnings.push(...scoped.warnings);
      if (scope === "project") anyProject = true;
      if (scope === "user") anyUser = true;
    }
    const allPaths = [...new Set(Object.values(byScope).flatMap((entry) => entry.paths ?? []))];
    manifest.installed[name] = {
      scope: Object.keys(byScope).sort().join(","),
      scopes: byScope,
      paths: allPaths,
      at: new Date().toISOString(),
    };
    summary.push(`${name} (${scopes.join(",")})`);
    ctx.actions.push(...local.actions);
    ctx.warnings.push(...local.warnings);
  }

  if (anyProject) installGitHook(root, ctx);
  if (anyUser) linkCli(ctx);
  if (anyProject && !which("ratchet")) {
    ctx.warnings.push("ratchet is not on PATH; run `ratchet install --harness <name> --user` to link ~/.local/bin/ratchet, or set RATCHET_BIN");
  }
  if (anyProject) {
    const sync = syncAgents(root, { check: ctx.dryRun });
    ctx.actions.push(`${sync.changed ? "update" : "unchanged"} ${sync.file}`);
  }

  // A narrow user install leaves the project copy that OpenCode also loads. Do
  // not call the machine current when the older copy is still what shadows it.
  if (args.has("user") || args.has("global")) {
    if (names.some((name) => name === "opencode" || name === "t3")) {
      const project = scopePaths("opencode", root, ctx.home).project;
      if (project && fs.existsSync(project) && !isCurrentAdapter(project, ctx.repoRoot, "opencode")) {
        ctx.warnings.push(
          `stale project plugin: ${project}; update it: ratchet install --harness opencode --project --yes`,
        );
      }
    }
  }

  if (!ctx.dryRun) saveManifest(root, manifest);

  for (const action of ctx.actions) out(action);
  for (const warning of ctx.warnings) out(`WARN  ${warning}`);
  out(ctx.dryRun ? "dry run: nothing written" : `installed: ${summary.join(", ")}`);
}

function commandUninstall(args) {
  const root = findRoot(process.cwd());
  const manifest = loadManifest(root);
  const explicit = args
    .all("harness")
    .flatMap((v) => String(v).split(","))
    .map((s) => s.trim())
    .filter(Boolean);
  const selected = explicit.length ? explicit : Object.keys(manifest.installed);
  if (!selected.length) {
    out("nothing installed");
    return;
  }

  const ctx = installContext(root, args);
  const protect = new Set(
    Object.entries(manifest.installed)
      .filter(([name]) => !selected.includes(name))
      .flatMap(([, record]) => record.paths ?? []),
  );
  for (const name of selected) {
    const record = manifest.installed[name];
    if (!record) {
      out(`skip ${name} (not installed)`);
      continue;
    }
    uninstallHarness(name, { ...ctx, scope: record.scope ?? ctx.scope }, record, protect);
    delete manifest.installed[name];
  }
  if (!ctx.dryRun) saveManifest(root, manifest);
  for (const action of ctx.actions) out(action);
  for (const warning of ctx.warnings) out(`WARN  ${warning}`);
  out(ctx.dryRun ? "dry run: nothing removed" : `uninstalled: ${selected.join(", ")}`);
}

function commandDisable(args) {
  const root = findRoot(process.cwd());
  if (!fs.existsSync(stateDir(root))) fail("No .ratchet directory. Run: ratchet init");
  const reason = String(args.one("reason", "no reason given"));
  writeJson(disabledPath(root), {
    disabled: true,
    reason,
    at: new Date().toISOString(),
    by: process.env.USER || null,
  });
  out(`ratchet DISABLED: ${reason}`);
  out("The guard will allow tool calls. Checks still run. Re-enable with: ratchet enable");
}

function commandEnable() {
  const root = findRoot(process.cwd());
  const file = disabledPath(root);
  if (fs.existsSync(file)) {
    fs.rmSync(file, { force: true });
    out("ratchet enabled");
  } else {
    out("ratchet is already enabled");
  }
}

/** Adapter files that exist on disk even when no manifest in this repo records them. */
function detectAdapters(root) {
  const home = process.env.HOME || process.env.USERPROFILE || os.homedir();
  const found = new Map();
  const add = (name, file, scope) => {
    if (!file || !fs.existsSync(file)) return;
    const list = found.get(name) ?? [];
    if (!list.some((item) => item.path === file)) list.push({ path: file, scope });
    found.set(name, list);
  };

  add("opencode", path.join(home, ".config", "opencode", "plugins", "ratchet.js"), "user");
  add("opencode", path.join(opencodeConfigDir(home), "plugins", "ratchet.js"), "user");
  add("opencode", path.join(root, ".opencode", "plugins", "ratchet.js"), "project");
  for (const [name, file] of [
    ["claude", path.join(home, ".claude", "settings.json")],
    ["codex", path.join(home, ".codex", "hooks.json")],
  ]) {
    if (fs.existsSync(file) && readText(file, "").includes("ratchet")) add(name, file, "user");
  }
  const dsh = dshPaths(home);
  if (
    fs.existsSync(dsh.plugin) &&
    fs.existsSync(dsh.patch) &&
    readText(dsh.patch, "").includes(DSH_PATCH_ID)
  ) add("dsh", dsh.plugin, "user");
  for (const [name, dir] of [
    ["pi", path.join(home, ".pi", "agent", "extensions")],
    ["pi", path.join(root, ".pi", "extensions")],
  ]) {
    if (!fs.existsSync(dir)) continue;
    let entries = [];
    try {
      entries = fs.readdirSync(dir);
    } catch {
      continue;
    }
    for (const entry of entries) {
      if (!entry.toLowerCase().includes("ratchet")) continue;
      const scope = path.resolve(dir).startsWith(path.resolve(root)) ? "project" : "user";
      add(name, path.join(dir, entry), scope);
    }
  }
  return found;
}

function formatAge(iso) {
  const ms = Date.now() - Date.parse(iso);
  if (!Number.isFinite(ms) || ms < 0) return "unknown age";
  const minutes = Math.floor(ms / 60000);
  if (minutes < 1) return "just now";
  if (minutes < 60) return `${minutes}m ago`;
  const hours = Math.floor(minutes / 60);
  if (hours < 24) return `${hours}h ${minutes % 60}m ago`;
  return `${Math.floor(hours / 24)}d ${hours % 24}h ago`;
}

function lastWriteAt(root, id) {
  if (!id) return null;
  const events = readJsonl(eventsPath(root, id));
  for (let i = events.length - 1; i >= 0; i -= 1) {
    if (events[i].op === "write") return events[i].ts ?? null;
  }
  return null;
}

function lastWriteLine(root, id) {
  const last = lastWriteAt(root, id);
  return last ? `${last}  (${formatAge(last)})` : "no writes yet";
}

/** The command `ratchet check` will run for this contract. */
function verifyText(contract) {
  if (contract?.attestation) return "(none: attested check)";
  return (contract.verify ?? []).map((entry) => entry.cmd).join(" && ") || "(none)";
}

/** An attestation record is a different kind of evidence from a command result. */
function isAttestationReport(checks) {
  return Boolean(checks && (checks.kind === "attestation" || checks.attestation));
}

/** Used and remaining budget in one place so both status views agree. */
function budgetFacts(contract, state) {
  const left = remainingBudget(contract, state);
  return {
    used: `${left.usedFiles}/${left.maxFiles} files, ${left.usedWrites}/${left.maxWrites} writes`,
    remaining: `${left.files} files, ${left.writes} writes`,
  };
}

function checksText(checks) {
  if (!checks) return "not run";
  if (isAttestationReport(checks)) {
    return `attested by ${checks.attestation?.by ?? "unknown"} (not a command run; ${checks.ranAt})`;
  }
  return `${checks.ok ? "pass" : "fail"} (${checks.ranAt})`;
}

/**
 * The fence line for status. The state comes from recorded decisions, not from
 * a backend probe: a machine that has sandbox-exec has not thereby fenced
 * anything. Availability only explains a state that has no action behind it.
 */
function sandboxStatusText(root, contract) {
  const detected = detectSandbox();
  const sandbox = loadConfig(root)?.sandbox ?? null;
  const enabled = sandbox?.enabled === true;
  const events = contract ? readJsonl(eventsPath(root, contract.id)) : [];
  const summary = summarizeSandboxEvidence(events);
  const available = detected.backend
    ? `${detected.backend} available`
    : `no backend (${detected.reason})`;

  // Recorded action wins over the current config: a run that was fenced stays
  // fenced on the record even if the config changed afterwards.
  if (summary.state === "on") {
    const advisory = summary.advisory ? `; ${summary.advisory} bash call(s) advisory` : "";
    return `on (${summary.mechanism ?? "write fence"} fenced ${summary.fenced} bash call(s)${advisory})`;
  }
  if (!enabled) {
    return sandbox && sandbox.enabled === false
      ? "off (write fence disabled in .ratchet/config.json)"
      : "off (write fence not enabled; set sandbox.enabled true to fence bash)";
  }
  if (summary.state === "off") {
    if (summary.advisory) {
      const backend = summary.backend ? `${summary.backend} was available` : "no backend was recorded";
      return `off (${summary.advisory} bash call(s) recorded without the fence; ${backend})`;
    }
    return `off (${summary.bash} bash call(s) recorded; no fenced decision)`;
  }
  if (!contract) return `unproven (no live contract; ${available})`;
  return `unproven (no bash call recorded under this contract; ${available})`;
}

/** Live contracts plus open runs that no longer own the pointer. */
function statusInventory(root) {
  const live = liveRuns(root);
  const liveIds = new Set(live.map((run) => run.id));
  const stranded = allRuns(root).filter((run) => !runFinished(root, run.id) && !liveIds.has(run.id));
  return { live, stranded };
}

function renderLive(root, live, userRoot) {
  if (!live.length) {
    out("live: none");
    return;
  }
  out(`live: ${live.length} contract(s) in this ${userRoot ? "user root" : "checkout"}`);
  for (const run of live) {
    out(
      `  ${run.id}  session: ${describeSession(run)}  ${run.goal}  ` +
        `(${formatAge(run.createdAt)}, last write: ${lastWriteAt(root, run.id) ?? "none"})`,
    );
  }
  if (live.length > 1) {
    if (userRoot) {
      out("note: user root; contracts fence their own scope. The manual contract stays the CLI fallback.");
    } else {
      out(
        "WARN  more than one live contract shares this checkout. The git index and working tree are shared, " +
          "so file conflicts are still possible. Use one worktree per lead.",
      );
    }
  }
}

function renderStranded(root, stranded) {
  if (!stranded.length) {
    out("stranded: none");
    return;
  }
  out(
    `stranded: ${stranded.length} open run(s) with no pointer  ` +
      '(close with ratchet abandon --run <id> --reason "...")',
  );
  for (const run of stranded) {
    out(`  ${run.id}  ${run.goal}  (${formatAge(run.createdAt)})`);
  }
}

function commandStatus(args) {
  const root = findRoot(process.cwd());
  const userRoot = isUserRoot(root);
  const sessionId = flagValue(args, "session");
  const contract = contractForSession(root, sessionId);
  const { live, stranded } = statusInventory(root);
  const disabled = disabledState(root);
  const manifest = loadManifest(root);
  out(`ratchet: ${disabled ? "DISABLED" : "enabled"}`);
  if (disabled) out(`  since ${disabled.at}: ${disabled.reason}`);
  out(`contract: ${contract ? `${contract.id}  (${contract.goal})` : "none"}${sessionId && !contract ? `  (session ${sessionId})` : ""}`);
  const stale = loadRun(root);
  if (stale && runFinished(root, stale.id) && stale.id !== contract?.id) {
    out(`stale: ${stale.id} is finished, but .ratchet/current still points at it`);
    out(`       clear with: ratchet abandon --run ${stale.id} --reason "stale pointer"`);
  }
  if (contract) {
    const state = loadState(root, contract.id);
    const checks = readJson(checksPath(root, contract.id), null);
    const budget = budgetFacts(contract, state);
    out(`goal:    ${contract.goal}`);
    out(`started: ${contract.createdAt}  (${formatAge(contract.createdAt)})`);
    out(`root:    ${contract.root ?? root}`);
    out(`session: ${describeSession(contract)}`);
    out(`scope:   ${contract.scope.join(", ") || "(none)"}${rescopes(contract)}`);
    if (contract.requireBrief) out(`brief:   ${BRIEF_FILE} (${shortHash(contract.requirementsHash)})`);
    out(`verify:  ${verifyText(contract)}`);
    out(`budgets: ${budget.used}${escalations(contract)}`);
    out(`remaining: ${budget.remaining}`);
    out(`checks:  ${checksText(checks)}`);
    out(`last:    ${lastWriteLine(root, contract.id)}`);
  }
  // The resume view names every live contract and every stranded run by id,
  // not just a count: an agent needs the id to check, bind, or abandon it.
  renderLive(root, live, userRoot);
  renderStranded(root, stranded);
  out(`sandbox: ${sandboxStatusText(root, contract)}`);
  const entries = Object.entries(manifest.installed);
  const listed = new Set(entries.flatMap(([, record]) => record.paths ?? []));
  const detected = detectAdapters(root);
  if (!entries.length && !detected.size) {
    out("installed: none");
    return;
  }
  out("installed:");
  for (const [name, record] of entries) {
    out(`  ${name.padEnd(9)} ${record.scope.padEnd(8)} ${record.paths.join(", ")}`);
  }
  // User-level adapters installed before a manifest existed (or from another
  // repo) still guard this project. Report them instead of "installed: none".
  for (const [name, list] of detected) {
    for (const item of list) {
      if (listed.has(item.path)) continue;
      out(`  ${name.padEnd(9)} ${item.scope.padEnd(8)} ${item.path}  (detected)`);
    }
  }
  // A host can load more than one copy. Report a copy that is not the bundled
  // adapter: it shadows the fix no matter which file the manifest calls current.
  const packageRoot = path.join(import.meta.dirname, "..");
  for (const copy of adapterCopies(root, manifest)) {
    if (isCurrentAdapter(copy.path, packageRoot, copy.name)) continue;
    out(`STALE  ${copy.path}: run ratchet install --harness ${copy.name} --${copy.scope}`);
  }
}

function commandSync(args) {
  const root = findRoot(process.cwd());
  const result = syncAgents(root, { check: args.has("check") });
  if (args.has("check")) {
    if (result.changed) {
      out("DRIFT: AGENTS.md is not in sync with .ratchet. Run: ratchet sync");
      process.exit(1);
    }
    out("AGENTS.md is in sync");
    return;
  }
  out(`synced ${result.file}`);

  if (args.has("install")) {
    const ctx = installContext(root, args);
    installHarness("opencode", ctx);
    installGitHook(root, ctx);
    for (const action of ctx.actions) out(action);
    for (const warning of ctx.warnings) out(`WARN  ${warning}`);
  }
}

function oneLine(text, max = 160) {
  const flat = String(text || "").replace(/\s+/g, " ").trim();
  if (!flat) return "";
  return flat.length > max ? `${flat.slice(0, max - 3).trimEnd()}...` : flat;
}

function briefText(root, contract, { guarded = true } = {}) {
  const state = loadState(root, contract.id);
  const lines = [
    `## Task contract ${contract.id}`,
    `Goal: ${contract.goal}`,
    `Role: ${contract.role}${contract.readOnly ? " (read-only)" : ""}`,
  ];
  if (contract.profile) {
    lines.push(`Profile: ${contract.profile}`);
    const skills = Array.isArray(contract.skills) ? contract.skills : [];
    if (!skills.length) {
      lines.push("Likely skills: none");
    } else {
      lines.push("Likely skills:");
      for (const skill of skills) {
        const where = skill.path || "(not installed)";
        const description = oneLine(skill.description);
        lines.push(`- ${skill.name}  ${where}${description ? `  ${description}` : ""}`);
      }
      lines.push("Read these skill files before coding. If none apply, say so.");
    }
  }
  lines.push(
    `Write scope: ${contract.scope.join(", ") || "(none)"}`,
    `Denied: ${contract.deny.join(", ") || "(none)"}`,
    `Budgets: ${state.files.size}/${contract.budgets.maxFiles} files, ${state.writes}/${contract.budgets.maxWrites} writes`,
    contract.attestation
      ? 'Verify: none (attested check: ratchet check --attest --by <who> --reason "...")'
      : `Verify: ${contract.verify.map((v) => v.cmd).join(" && ") || "(none)"}`,
    "",
  );
  if (guarded) {
    lines.push(
      "Enforced by the guard, not by this prompt:",
      "- Writes outside the scope are denied. Reads are allowed.",
      contract.attestation
        ? "- `ratchet done` refuses without a recorded attestation."
        : "- `ratchet done` refuses without a passing `ratchet check`.",
      "",
      "If a write is blocked, finish within scope or start a new contract with a wider scope.",
    );
  } else {
    lines.push(
      "Enforced after the run, not during it:",
      "- The wrapper runs the verify commands when the command exits.",
      "- It cannot deny a tool call. The git hook and CI remain the authority.",
      "",
      "Keep the work inside the scope. The checks at the end decide whether it passed.",
    );
  }
  return lines.join("\n");
}

function commandPrompt(args) {
  const root = findRoot(process.cwd());
  const contract = requireContract(root, flagValue(args, "session"));
  const state = loadState(root, contract.id);
  const brief = {
    run: contract.id,
    goal: contract.goal,
    role: contract.role,
    readOnly: contract.readOnly,
    writeScope: contract.scope,
    denied: contract.deny,
    budgets: contract.budgets,
    used: { files: state.files.size, writes: state.writes },
    verify: contract.verify.map((v) => v.cmd),
    ...(contract.profile ? { profile: contract.profile } : {}),
    ...(Array.isArray(contract.skills) && contract.skills.length ? { skills: contract.skills } : {}),
  };
  if (args.has("json")) {
    out(JSON.stringify(brief, null, 2));
    return;
  }
  out(briefText(root, contract));
}

/**
 * A delegate row's reason is a teaching message for the model. A human reading
 * the report needs the fact, so the structured record supplies the line.
 */
function reportReason(entry) {
  const delegate = entry.delegate;
  if (!delegate) return entry.reason ? `  — ${entry.reason}` : "";
  if (delegate.resume) return "  — resume";
  if (delegate.approved) return "  — waived by approval";
  if (Array.isArray(delegate.missing) && delegate.missing.length) {
    return `  — brief missing: ${delegate.missing.join(", ")}`;
  }
  if (delegate.open_none) return "  — open: none";
  return "";
}

/** Decisions with no contract. They are the only trail an idle repo has. */
function printUnbound(unbound) {
  out("");
  out(`unbound: ${unbound.length} decision(s) outside a contract`);
  for (const e of unbound.slice(-20)) {
    const detail = e.delegate?.description || (e.paths ?? []).join(", ") || "-";
    out(`${String(e.decision).toUpperCase().padEnd(5)} ${String(e.tool).padEnd(6)} ${detail}${reportReason(e)}`);
  }
}

function commandReport(args) {
  const root = findRoot(process.cwd());
  // After done the pointer is released, so fall back to the newest run.
  const contract = contractForSession(root, flagValue(args, "session")) ?? latestRun(root);
  // Decisions made while no contract was live have no run to attach to. They
  // are the only trail an idle repo has, so report prints them without a run.
  const unbound = readJsonl(path.join(stateDir(root), "events.jsonl"));
  if (!contract) {
    if (!unbound.length) {
      fail('No run found. Start one with: ratchet task start --role coder --goal "..." --scope "src/**"');
    }
    if (args.has("json")) {
      const empty = (predicate) => unbound.filter(predicate).length;
      out(
        JSON.stringify(
          {
            summary: {
              id: null,
              allow: empty((e) => e.decision === "allow"),
              deny: empty((e) => e.decision === "deny"),
              unresolved: empty((e) => e.unresolved),
            },
            checks: null,
            events: unbound,
          },
          null,
          2,
        ),
      );
      return;
    }
    out("run:     (none)");
    printUnbound(unbound);
    return;
  }
  const events = readJsonl(eventsPath(root, contract.id));
  const checks = readJson(checksPath(root, contract.id), null);
  const summary = {
    id: contract.id,
    goal: contract.goal,
    allow: events.filter((e) => e.decision === "allow").length,
    deny: events.filter((e) => e.decision === "deny").length,
    unresolved: events.filter((e) => e.unresolved).length,
  };
  if (args.has("json")) {
    out(JSON.stringify({ summary, checks, events }, null, 2));
    return;
  }
  out(`run:     ${contract.id}`);
  out(`goal:    ${contract.goal}`);
  out(`events:  ${summary.allow} allow, ${summary.deny} deny${summary.unresolved ? `, ${summary.unresolved} unresolved` : ""}`);
  out(`checks:  ${checksText(checks)}`);
  out("");
  for (const e of events) {
    // A delegate row names the task it tried to hand off, not a path.
    const detail = e.delegate?.description || (e.paths ?? []).join(", ") || "-";
    out(`${e.decision.toUpperCase().padEnd(5)} ${String(e.tool).padEnd(6)} ${detail}${reportReason(e)}`);
  }

  // Decisions made while no contract was live have no run to attach to.
  if (unbound.length) printUnbound(unbound);

  const outside = taskScopeViolations(root, contract);
  if (outside.length) {
    out("");
    out(`outside scope: ${outside.length} changed path(s)`);
    for (const p of outside.slice(0, 20)) out(`  ${p}`);
  }
}

function commandEvidence(args) {
  const root = findRoot(process.cwd());
  const id = String(args.one("run", "")).trim();
  const contract = id
    ? loadRun(root, id)
    : contractForSession(root, flagValue(args, "session")) ?? latestRun(root);
  if (!contract) fail("No run found. Start one with: ratchet task start --role coder --goal \"...\" --scope \"src/**\"");
  let ci = null;
  if (args.has("ci")) {
    const commit = commitForRun(root, contract);
    ci = { recorded: true, commit, ...ciStatus(root, commit) };
  }
  const evidence = buildEvidence(root, contract, { ci });
  // The certificate builder keeps command results. An attestation is not a
  // command result, so it gets its own block and the checks line stays empty.
  const storedChecks = readJson(checksPath(root, contract.id), null);
  if (isAttestationReport(storedChecks)) {
    evidence.attestation = storedChecks.attestation ?? null;
    if (evidence.checks) {
      evidence.checks.kind = "attestation";
      evidence.checks.attested = true;
      evidence.checks.ok = Boolean(storedChecks.ok);
      evidence.checks.attestation = storedChecks.attestation ?? null;
    }
  } else if (evidence.checks && storedChecks) {
    // Name the exact head and tree the command covered. The result builder in
    // lib/evidence.mjs predates this record, so attach it here.
    evidence.checks.head = storedChecks.head ?? null;
    evidence.checks.tree = storedChecks.tree ?? null;
  }
  const clean = evidenceClean(evidence);
  if (args.has("json")) {
    out(JSON.stringify({ ...evidence, clean }, null, 2));
    process.exit(clean ? 0 : 1);
  }

  out(`EVIDENCE  ${evidence.run}`);
  out(`goal:       ${evidence.goal}`);
  out(`verdict:    ${evidence.verdict}${clean ? "" : "  (not clean)"}`);
  out(`started:    ${evidence.startedAt}`);
  if (evidence.finishedAt) out(`finished:   ${evidence.finishedAt}`);
  out(`scope:      ${evidence.contract.scope.join(", ") || "(none)"}`);
  out(
    `verify:     ${
      evidence.contract.verify.join(" && ") ||
      (evidence.attestation ? "(none: attested check)" : "(none)")
    }`,
  );
  if (evidence.attestation) {
    out("checks:     none (attestation, not a command run)");
    out(
      `attestation: by ${evidence.attestation.by} at ${evidence.attestation.head ?? "(no git head)"}  (${evidence.attestation.at})`,
    );
    out(`reason:     ${evidence.attestation.reason}`);
  } else if (evidence.checks) {
    const passed = evidence.checks.results.filter((entry) => entry.status === 0).length;
    out(`checks:     ${passed}/${evidence.checks.results.length} pass  (${evidence.checks.ranAt})`);
    if (evidence.checks.head) {
      out(`checked:    ${shortHash(evidence.checks.head)}  (tree ${shortHash(evidence.checks.tree)})`);
    }
    for (const entry of evidence.checks.results) {
      out(`  ${entry.status === 0 ? "PASS" : "FAIL"}  ${entry.id}  ${entry.cmd}`);
    }
  } else {
    out("checks:     none recorded");
  }
  out(`changes:    ${evidence.changes.count} file(s), ${evidence.changes.outsideCount} outside scope`);
  for (const p of evidence.changes.changed.slice(0, 20)) {
    out(`  ${evidence.changes.outside.includes(p) ? "OUT " : "    "}${p}`);
  }
  out(`guard:      ${evidence.guard.events} event(s), ${evidence.guard.writes ?? "?"} write(s)`);
  const accepted = evidence.exceptions.recorded ?? [];
  out(
    `exceptions: ${evidence.exceptions.amendments.length} amendment(s), ` +
      `${evidence.exceptions.approvals.length} approval(s)` +
      `${accepted.length ? `, ${accepted.length} accepted` : ""}`,
  );
  for (const entry of accepted) {
    out(`  ${entry.kind}: ${entry.reason}`);
    if (entry.paths?.length) {
      const shown = entry.paths.slice(0, 5).join(", ");
      const more = entry.paths.length > 5 ? `, +${entry.paths.length - 5}` : "";
      out(`    ${entry.paths.length} path(s): ${shown}${more}`);
    }
  }
  out(`rules:      ${evidence.rules.configured ? `${evidence.rules.total} rule(s), ${evidence.rules.errors} error(s)` : "not configured"}`);
  if (evidence.ci.recorded) {
    out(`ci:         ${evidence.ci.state}  ${evidence.ci.workflow ?? "(no workflow)"}  ${evidence.ci.url ?? ""}`.trimEnd());
    out(`  checked:  ${evidence.ci.checkedAt}  commit ${String(evidence.ci.commit ?? "").slice(0, 12)}`);
    out(`  reason:   ${evidence.ci.reason}`);
    if (evidence.ci.state === "fail" && evidence.ci.runId) {
      out(`  next:     gh run view ${evidence.ci.runId} --log-failed`);
    }
  } else {
    out("ci:         not recorded (ask on demand: ratchet evidence --ci)");
  }
  if (!clean) out("NOTE: this run is not clean; do not present it as done.");
  process.exit(clean ? 0 : 1);
}

function renderDigest(digest, header) {
  const c = digest.counts;
  out(header);
  if (!digest.total) {
    out("runs:       0");
    out('next:       ratchet task start --role coder --goal "..." --scope "src/**"');
    return;
  }
  out(`runs:       ${c.done} done · ${c.abandoned} abandoned · ${c.failed} failed · ${c.open} open`);
  out(`checks:     ${c.checksPass} pass · ${c.checksFail} fail · ${c.checksUnknown} unknown`);
  out(`scope:      ${c.outsideRuns} run(s) with outside changes`);
  out(`guard:      ${c.wired}/${c.runs} wired · ${c.events} events · ${c.denies} deny`);
  if (digest.history?.blind) {
    out(`history:    ${digest.history.blind} run(s) before guard wiring (not counted)`);
  }
  out(`exceptions: ${c.amendments} amendment(s) · ${c.approvals} approval(s)`);
  if (digest.ci) {
    const status = digest.ci.status ?? {};
    const where = [status.workflow, status.url].filter(Boolean).join(" · ");
    out(`ci:         ${status.state ?? "unknown"}${where ? ` · ${where}` : ""}  (run ${digest.ci.run})`);
    if (status.reason) out(`            ${status.reason}`);
  }
  out(`rules:      ${digest.rules.configured ? `${digest.rules.total} rule(s) · ${digest.rules.errors} error(s)` : "not configured"}`);
  if (digest.attention.length) {
    out("worker fixes:");
    for (const item of digest.attention) out(`  - ${item}`);
  }
  if (digest.decisions.length) {
    out("decisions:");
    for (const decision of digest.decisions) {
      const where = decision.run ? `[${decision.run}] ` : "";
      out(`  - ${where}${decision.reason}`);
      if (decision.next) out(`    next: ${decision.next}`);
    }
  }
  if (digest.exceptions.length) {
    out("exceptions:");
    for (const exception of digest.exceptions) {
      out(`  - ${exception.run}  ${exception.kind}  ${exception.reason}`);
    }
  }
  if (!digest.attention.length && !digest.decisions.length) {
    out("health:     no attention items");
  }
}

/** CI for the current or latest run, scoped to --thread when it is given. */
function digestCi(root, thread) {
  const contract = contractForSession(root, null) ?? latestRun(root);
  if (!contract) return null;
  if (thread && !contractSessions(contract).includes(thread)) return null;
  const commit = commitForRun(root, contract);
  return { run: contract.id, commit, status: ciStatus(root, commit) };
}

function commandDigest(args) {
  const thread = flagValue(args, "thread");
  const limit = Number(args.one("limit", 30));
  const requested = args
    .all("root")
    .flatMap((value) => String(value).split(","))
    .map((value) => value.trim())
    .filter(Boolean);
  // No registry: `--root` is an explicit list of checkouts, defaulting to this
  // one. A rollup per project keeps two unrelated repos from sharing a health
  // verdict.
  const roots = [...new Set((requested.length ? requested : [process.cwd()]).map((value) => {
    const abs = path.resolve(value);
    if (!fs.existsSync(abs) || !fs.statSync(abs).isDirectory()) {
      fail(`--root ${value} is not a directory. Pass a project path, for example: ratchet digest --root ../other-repo`);
    }
    return findRoot(abs);
  }))];
  const reports = roots.map((root) => ({
    root,
    digest: buildDigest(root, {
      limit,
      thread,
      ci: args.has("ci") ? digestCi(root, thread) : null,
    }),
  }));
  const single = roots.length === 1;
  // An explicit `--root` always prints a rollup, even with no runs yet. The
  // default (no --root) keeps the old "start a task" refusal.
  if (single && !reports[0].digest.total && !requested.length) {
    fail(
      thread
        ? `No runs for thread ${thread}. Start one with: ratchet task start --session ${thread} --role coder --goal "..." --scope "src/**"`
        : "No runs found. Start one with: ratchet task start --role coder --goal \"...\" --scope \"src/**\"",
    );
  }
  const healthy = reports.every(
    ({ digest }) => digest.attention.length === 0 && digest.decisions.length === 0,
  );
  if (args.has("json")) {
    if (single) {
      out(JSON.stringify({ root: roots[0], ...reports[0].digest, healthy }, null, 2));
    } else {
      out(
        JSON.stringify(
          { healthy, roots: reports.map(({ root, digest }) => ({ root, ...digest })) },
          null,
          2,
        ),
      );
    }
    process.exit(healthy ? 0 : 1);
  }

  for (const { root, digest } of reports) {
    const header = single
      ? `RATCHET DIGEST  last ${digest.total} run(s)${thread ? ` for thread ${thread}` : ""}${requested.length ? `  (${root})` : ""}`
      : `RATCHET DIGEST  ${root}`;
    renderDigest(digest, header);
    if (!single) out("");
  }
  process.exit(healthy ? 0 : 1);
}

function commandCi(args) {
  const root = findRoot(process.cwd());
  const runId = flagValue(args, "run");
  let contract = null;
  if (runId) {
    contract = loadRun(root, runId);
    if (!contract) fail(`no run ${runId}. Check the id with: ratchet status`, 1);
  } else {
    contract = contractForSession(root, null);
  }
  const commit = commitForRun(root, contract);
  if (!commit) {
    fail("Cannot resolve a commit to check. Run: git rev-parse HEAD (or pass --run <id> inside the repo)", 1);
  }
  const status = ciStatus(root, commit);
  const payload = { run: contract?.id ?? null, commit, ...status };
  if (args.has("json")) {
    out(JSON.stringify(payload, null, 2));
    process.exit(status.state === "fail" ? 1 : 0);
  }
  out(`CI  ${commit.slice(0, 12)}  ${status.state}${contract ? `  (run ${contract.id})` : ""}`);
  out(`workflow: ${status.workflow ?? "(none)"}`);
  out(`url:      ${status.url ?? "(none)"}`);
  out(`checked:  ${status.checkedAt}`);
  out(`reason:   ${status.reason}`);
  if (status.state === "fail") {
    out(
      `next:     ${status.runId ? `gh run view ${status.runId} --log-failed` : "open the failed workflow, then push a fix"}`,
    );
    out(`          re-check with: ratchet ci${contract ? ` --run ${contract.id}` : ""}`);
    process.exit(1);
  }
  if (status.state === "unknown") {
    out("next:     verify GitHub CLI with: gh auth status");
  }
}

function commandArch(args) {
  const root = findRoot(process.cwd());
  const config = loadConfig(root) ?? {};
  const report = architectureCheck(root, config);
  if (args.has("json")) {
    out(JSON.stringify({ root, ...report }, null, 2));
    process.exit(report.ok ? 0 : 1);
  }
  if (!report.configured) {
    out("ARCH  no architecture rules (add architecture.forbidden or architecture.cycles to .ratchet/config.json)");
    return;
  }
  out(`ARCH  ${report.files} file(s) · ${report.imports ?? 0} import(s) · ${report.violations.length} violation(s)`);
  for (const violation of report.violations) {
    out(`FAIL  ${violation.rule}  ${violation.from} -> ${violation.to}  (${violation.reason})`);
  }
  if (!report.ok) {
    out("next: fix the import, or update architecture rules in .ratchet/config.json; then run: ratchet arch");
    process.exit(1);
  }
  out("boundary: pass (declared import edges only, not design quality)");
}

/** Byte sizes for the retention report, in the module's own units. */
function humanBytes(bytes) {
  const n = Number(bytes) || 0;
  if (n >= 1024 * 1024) return `${(n / (1024 * 1024)).toFixed(1)} MiB`;
  if (n >= 1024) return `${(n / 1024).toFixed(1)} KiB`;
  return `${n} bytes`;
}

/** The optional inline review a merge record can carry. */
function mergeReview(args) {
  const by = flagValue(args, "review-by");
  const verdict = flagValue(args, "verdict");
  const note = flagValue(args, "note");
  const ref = flagValue(args, "review-ref");
  if (!by && !verdict && !note && !ref) return undefined;
  return {
    ...(by ? { by } : {}),
    ...(verdict ? { verdict } : {}),
    ...(note ? { note } : {}),
    ...(ref ? { ref } : {}),
  };
}

/** Every reason a merge was refused, in one refusal. */
function mergeRefusal(plan) {
  const lines = [
    `REFUSED: cannot merge "${plan.branch || "(no branch)"}" into ${plan.onto || "(detached HEAD)"}`,
    ...plan.errors.map((problem) => `  ${problem}`),
  ];
  if (plan.dirty.length) {
    lines.push("changed paths:", ...plan.dirty.slice(0, 20).map((p) => `  ${p}`));
  }
  if (plan.outside.length) {
    lines.push(
      "outside the contract scope:",
      ...plan.outside.slice(0, 20).map((p) => `  ${p}`),
      'Widen the contract on the record: ratchet task rescope --add "<glob>" --reason "..."',
    );
  }
  lines.push("Nothing was merged.");
  return lines.join("\n");
}

function renderMergePlan(plan, recordPath) {
  out(`MERGE  ${plan.branch} -> ${plan.onto}`);
  out(`from:    ${shortHash(plan.from)}`);
  out(`to:      ${shortHash(plan.to)}`);
  out(`paths:   ${plan.paths.length} incoming`);
  for (const p of plan.paths.slice(0, 20)) out(`  ${p}`);
  if (plan.paths.length > 20) out(`  ... ${plan.paths.length - 20} more`);
  if (plan.review) out(`review:  ${plan.review.by}  ${plan.review.verdict}`);
  out(`record:  ${recordPath}`);
}

/**
 * Fast-forward the current branch from another branch. The live contract's
 * scope is the gate: every incoming path must be inside it, and the tree must
 * be clean. `--dry-run` runs the same inspection and changes nothing.
 */
function commandMerge(args) {
  const root = findRoot(process.cwd());
  const contract = requireContract(root, flagValue(args, "session"));
  const branch = flagValue(args, "branch");
  if (!branch) fail('merge needs --branch <name>. Example: ratchet merge --branch feature --dry-run');
  const dryRun = args.has("dry-run");
  const review = mergeReview(args);
  const options = { branch, contract, review };
  const recordPath = mergeRecordPath(root, contract);

  const plan = inspectMerge(root, options);
  if (!plan.ok) {
    if (args.has("json")) {
      out(JSON.stringify({ dryRun, ...plan, recordPath }, null, 2));
      process.exit(1);
    }
    fail(mergeRefusal(plan));
  }
  if (!args.has("json")) renderMergePlan(plan, repoRel(root, recordPath));
  if (dryRun) {
    if (args.has("json")) {
      out(JSON.stringify({ dryRun: true, merged: false, head: null, ...plan, recordPath }, null, 2));
    } else {
      out("dry run: HEAD is unchanged.");
    }
    return;
  }

  const result = fastForwardMerge(root, { ...options, recordPath });
  if (args.has("json")) {
    out(JSON.stringify({ dryRun: false, ...result }, null, 2));
    process.exit(result.ok ? 0 : 1);
  }
  if (!result.ok) fail(mergeRefusal(result));
  if (result.merged) out(`merged:  HEAD is now ${shortHash(result.head)}`);
  else out("already up to date: nothing to merge.");
}

/**
 * Record an independent reviewer run's verdict beside the reviewer's contract.
 * The module owns the trust checks; the CLI only loads the two runs and prints
 * every problem at once. A "fail" verdict is a valid record.
 */
function commandReview(args) {
  const root = findRoot(process.cwd());
  const workId = flagValue(args, "work");
  const reviewerId = flagValue(args, "reviewer");
  if (!workId) fail('review needs --work <run-id>. List runs with: ratchet history');
  if (!reviewerId) {
    fail('review needs --reviewer <run-id>: the read-only contract that did the review');
  }
  const work = loadRun(root, workId);
  if (!work) fail(`no run ${workId}. List runs with: ratchet history`);
  const reviewer = loadRun(root, reviewerId);
  if (!reviewer) fail(`no run ${reviewerId}. List runs with: ratchet history`);

  const result = recordReview(root, {
    work,
    reviewer,
    verdict: flagValue(args, "verdict"),
    reason: flagValue(args, "reason"),
    approachHash: flagValue(args, "approach-hash"),
    overwrite: args.has("overwrite"),
  });
  if (args.has("json")) {
    out(JSON.stringify(result, null, 2));
    process.exit(result.ok ? 0 : 1);
  }
  if (!result.ok) {
    fail(
      [
        "REFUSED: cannot record the review",
        ...result.problems.map((problem) => `  ${problem}`),
        "A review is evidence only when the reviewer could not have written the work.",
      ].join("\n"),
    );
  }
  const record = result.record;
  out(`REVIEW  ${record.reviewer.run}`);
  out(`work:     ${record.work.run}`);
  out(`verdict:  ${record.verdict}`);
  out(`reason:   ${record.reason}`);
  out(`head:     ${shortHash(record.head)}`);
  if (record.approachHash) out(`approach: ${record.approachHash}`);
  out(`record:   ${repoRel(root, result.path)}`);
}

function historyNumber(args, flag, min = 0) {
  const raw = args.one(flag);
  if (raw === undefined) return undefined;
  if (raw === true) fail(`--${flag} must be a whole number >= ${min}`);
  const value = Number(raw);
  if (!Number.isInteger(value) || value < min) {
    fail(`--${flag} must be a whole number >= ${min}`);
  }
  return value;
}

/** Only the flags the caller passed move the policy; the module keeps the rest. */
function historyPolicy(args) {
  const policy = {};
  const maxAgeDays = historyNumber(args, "max-age-days");
  if (maxAgeDays !== undefined) policy.maxAgeDays = maxAgeDays;
  const maxBytes = historyNumber(args, "max-bytes");
  if (maxBytes !== undefined) policy.maxBytes = maxBytes;
  const keepDone = historyNumber(args, "keep-done", 1);
  if (keepDone !== undefined) policy.keepDone = keepDone;
  return policy;
}

/**
 * Retention for `.ratchet/runs`. Planning is read-only and is the default;
 * `--apply` is the only way to delete an old run or compact an event log.
 */
function commandHistory(args) {
  const root = findRoot(process.cwd());
  if (!fs.existsSync(stateDir(root))) fail("No .ratchet directory. Run: ratchet init");
  const apply = args.has("apply");
  let result;
  try {
    result = applyHistory(root, { apply, policy: historyPolicy(args) });
  } catch (err) {
    fail(`history: ${err.message}`);
  }
  if (args.has("json")) {
    out(JSON.stringify(result, null, 2));
    return;
  }

  const removes = result.actions.filter((action) => action.action === "remove").length;
  const compacts = result.actions.filter((action) => action.action === "compact").length;
  out(`HISTORY  ${result.root}`);
  out(
    `runs:     ${result.totals.runs}  (${result.totals.finished} finished, ${result.totals.open} open)  ` +
      humanBytes(result.totals.bytes),
  );
  out(
    `policy:   age ${result.policy.maxAgeDays === null ? "none" : `${result.policy.maxAgeDays} day(s)`}, ` +
      `bytes ${result.policy.maxBytes === null ? "none" : humanBytes(result.policy.maxBytes)}, ` +
      `keep-done ${result.policy.keepDone}`,
  );
  if (!result.actions.length) {
    out("plan:     nothing to do");
  } else {
    out(
      `plan:     ${removes} remove, ${compacts} compact  (${humanBytes(result.estimatedBytes)} reclaimable)`,
    );
    for (const action of result.actions) {
      out(`  ${action.action.padEnd(7)} ${action.run}  ${action.reason}`);
    }
  }
  if (result.budget.limit !== null) {
    out(
      `budget:   ${humanBytes(result.budget.estimatedBytes)} finished bytes retained, ` +
        `limit ${humanBytes(result.budget.limit)}` +
        (result.budget.overBudget ? `, over by ${humanBytes(result.budget.residualBytes)}` : ""),
    );
  }
  if (result.protected.length) {
    out(`protected: ${result.protected.length} run(s)`);
    for (const item of result.protected.slice(0, 10)) out(`  ${item.run}  ${item.reason}`);
    if (result.protected.length > 10) out(`  ... ${result.protected.length - 10} more`);
  }
  if (!apply) {
    out("dry run: nothing changed. Apply with: ratchet history --apply");
    return;
  }
  if (!result.outcomes.length) {
    out("outcomes: none");
    return;
  }
  out("outcomes:");
  for (const outcome of result.outcomes) {
    out(`  ${outcome.status.padEnd(7)} ${outcome.action.padEnd(7)} ${outcome.run}  ${outcome.reason}`);
  }
  out(
    `record:   ${repoRel(root, result.record.file)}  ` +
      `(${result.record.recorded} new, ${result.record.entries} total)`,
  );
}

/**
 * Bring stale installed adapter copies up to the bundled files. The default is
 * to act, like install and uninstall; `--dry-run` prints the plan and writes
 * nothing. The restart warning is the module's, not the CLI's.
 */
function commandUpdate(args) {
  const root = findRoot(process.cwd());
  const repoRoot = path.join(import.meta.dirname, "..");
  const dryRun = args.has("dry-run");
  const plan = planAdapterUpdates({ root, repoRoot });

  if (dryRun) {
    if (args.has("json")) {
      out(JSON.stringify({ dryRun: true, plan, updated: [], skipped: [], actions: [], warnings: [] }, null, 2));
      return;
    }
    if (!plan.length) {
      out("UPDATE  adapters: none stale");
      return;
    }
    out(`UPDATE  ${plan.length} stale adapter(s)`);
    for (const item of plan) out(`  ${item.name.padEnd(9)} ${item.scope.padEnd(8)} ${item.path}`);
    out("dry run: nothing written. Apply with: ratchet update");
    return;
  }

  const result = updateAdapters({ root, repoRoot, force: args.has("force") });
  if (args.has("json")) {
    out(JSON.stringify({ dryRun: false, ...result }, null, 2));
    return;
  }
  if (!result.plan.length) {
    out("UPDATE  adapters: none stale");
    return;
  }
  out(`UPDATE  ${result.plan.length} stale adapter(s)`);
  for (const item of result.updated) {
    out(`  updated  ${item.name.padEnd(9)} ${item.scope.padEnd(8)} ${item.path}`);
  }
  for (const item of result.skipped) {
    out(`  skipped  ${item.name.padEnd(9)} ${item.scope.padEnd(8)} ${item.path}`);
  }
  for (const warning of result.warnings) out(`WARN  ${warning}`);
  if (!result.updated.length) out("updated: none; every path was refused (see above)");
  else out(`updated: ${result.updated.length}  skipped: ${result.skipped.length}`);
}

/**
 * Per-command help. `ratchet help <command>` and `<command> --help` answer the
 * question asked instead of dumping every command into the terminal.
 */
const COMMAND_HELP = {
  init: {
    summary: "Detect the repo's checks and write .ratchet/config.json.",
    usage: "ratchet init [--force] [--root <path>]",
    flags: [
      ["--force", "replace an existing .ratchet/config.json"],
      ["--root <path>", "initialise another directory (default: cwd)"],
    ],
    examples: ["ratchet init"],
    notes: ["A git worktree inherits its main checkout's checks and gates; runs stay worktree-local."],
  },
  brief: {
    summary: "Write or validate the requirements intake that a contract can lock.",
    usage: "ratchet brief [--init] [--check] [--from <file>] [--force]",
    flags: [
      ["--init", "write the empty .ratchet/requirements.md template"],
      ["--check", "validate the required sections and report what is missing"],
      ["--from <file>", "render answers from a JSON or Markdown file"],
      ["--force", "replace an existing template"],
    ],
    examples: ["ratchet brief --init", "ratchet brief --check"],
    notes: [
      'task start --require-brief locks the file by hash; accept an intended edit with: ratchet amend --brief --reason "..."',
    ],
  },
  task: {
    summary: "Start, inspect, bind, or amend a task contract.",
    usage: "ratchet task <start|status|bind|escalate|rescope> [options]",
    examples: [
      'ratchet task start --role coder --goal "..." --scope "src/**" --verify "npm test"',
      "ratchet task status --session <id>",
      "ratchet task bind --session <child-id> --run <lead-run>",
    ],
    notes: [
      "A repo root allows one writer contract at a time. A second writer is refused before state changes; use git worktree add for a separate checkout.",
      "A user root keeps the shared manual-plus-session model.",
    ],
  },
  "task start": {
    summary: "Write a contract and make it the current boundary.",
    usage:
      'ratchet task start [--session <id>] [--user] --role coder --goal "..." --scope "src/**" [--scope "tests/**"] [--max-files N] [--max-writes N] [--verify "npm test" | --attest] [--require-brief] [--require-clean] [--pstack] [--bend] [--force]',
    flags: [
      ["--goal \"...\"", "what the task changes (required)"],
      ["--scope <glob>", "write fence, repeat or comma-separate (required unless --read-only)"],
      ["--role <role>", "coder (default), reviewer/scout/researcher (read-only), or deploy"],
      ["--session <id>", "bind the contract to one harness session"],
      ["--user", "root a narrow contract at $HOME instead of the repo"],
      ["--max-files N", "distinct files the run may charge"],
      ["--max-writes N", "write events the run may charge"],
      ["--verify <cmd>", "a command that can fail; repeat for more than one"],
      ["--attest", "declare an attested check instead of a command (no --verify, no config checks)"],
      ["--read-only", "allow inspection without a verify command"],
      ["--require-clean", "refuse to start from a dirty tracked tree"],
      ["--require-brief", "lock a valid .ratchet/requirements.md by hash"],
      ["--pstack", "gate source changes behind .ratchet/plan.md and sketch.md"],
      ["--bend", "gate Bend changes behind LAWS.bend"],
      ["--deny <glob>", "add a denied path to this contract"],
      ["--force", "replace a live contract the caller owns"],
    ],
    examples: [
      'ratchet task start --role coder --goal "fix the parser" --scope "src/**" --verify "npm test"',
      'ratchet task start --role coder --goal "review the design" --scope "docs/**" --attest',
      "ratchet task start --role deploy --goal \"ship main\" --verify \"gh run watch\"",
    ],
    notes: [
      "A repo root allows one writer contract at a time. A second writer is refused before state changes; use git worktree add for a separate checkout.",
      "A user root keeps manual and session contracts coexisting; --force still replaces only the caller's own run.",
      "An attested contract runs no commands. It is for a document or a design review, not for a change a command can judge.",
    ],
  },
  "task status": {
    summary: "Show the contract a session is working under, plus live and stranded runs.",
    usage: "ratchet task status [--session <id>]",
    flags: [["--session <id>", "resolve the contract bound to this session or worker alias"]],
    examples: ["ratchet task status", "ratchet task status --session <id>"],
    notes: [
      "Prints goal, scope, verify command, remaining budget, live contract ids, and stranded run ids.",
      "The sandbox line says on, off, or unproven from the run's recorded decisions, not from a backend probe.",
    ],
  },
  "task bind": {
    summary: "Attach a worker session to the lead's contract.",
    usage: "ratchet task bind --session <child-id> [--run <id> | --lead <session-id>]",
    flags: [
      ["--session <child-id>", "the worker session to bind (required)"],
      ["--run <id>", "the lead's run, when it is not the current contract"],
      ["--lead <session-id>", "resolve the lead's contract by its session"],
    ],
    examples: ["ratchet task bind --session child-1 --run 20261129-120000-task"],
    notes: [
      "The worker inherits scope, budgets, checks, and evidence. It cannot close or amend the lead's run.",
    ],
  },
  "task escalate": {
    summary: "Raise a live contract's budget on the record.",
    usage: 'ratchet task escalate [--session <id>] --max-files N --max-writes N --reason "..."',
    flags: [
      ["--session <id>", "the lead session (or a manual contract)"],
      ["--max-files N", "new distinct-file ceiling"],
      ["--max-writes N", "new write-event ceiling"],
      ["--reason \"...\"", "why the budget moved (required)"],
    ],
    examples: ['ratchet task escalate --max-writes 200 --reason "two more test files than planned"'],
    notes: ["Escalate only raises a budget, and only the lead session may call it."],
  },
  "task rescope": {
    summary: "Add write scope to a live contract on the record.",
    usage: 'ratchet task rescope [--session <id>] --add "glob" --reason "..."',
    flags: [
      ["--session <id>", "the lead session (or a manual contract)"],
      ["--add <glob>", "one glob to add; repeat or comma-separate"],
      ["--reason \"...\"", "why the scope moved (required)"],
    ],
    examples: ['ratchet task rescope --add "adapters/**" --reason "commit the adapter change"'],
    notes: ["Add-only. The run, base, event log, and certificate stay the same."],
  },
  report: {
    summary: "Show the guard's allow/deny trail for a run.",
    usage: "ratchet report [--session <id>] [--json]",
    flags: [
      ["--session <id>", "resolve the run by session"],
      ["--json", "machine-readable output"],
    ],
    examples: ["ratchet report", "ratchet report --json"],
  },
  evidence: {
    summary: "Print the run certificate: checks, changes, exceptions, and CI.",
    usage: "ratchet evidence [--run <id> | --session <id>] [--ci] [--json]",
    flags: [
      ["--run <id>", "certificate for one run"],
      ["--session <id>", "resolve the run by session"],
      ["--ci", "attach the cached CI status for the run's commit"],
      ["--json", "machine-readable output"],
    ],
    examples: ["ratchet evidence", "ratchet evidence --run <id> --ci"],
  },
  digest: {
    summary: "Roll up recent runs, guard wiring, scope, and outstanding fixes.",
    usage: "ratchet digest [--limit N] [--thread <id>] [--root <path>] [--ci] [--json]",
    flags: [
      ["--limit N", "how many recent runs to include (default 30)"],
      ["--thread <id>", "filter to one session or worker alias"],
      ["--root <path>", "checkout to report; repeat for several"],
      ["--ci", "attach the current run's cached CI status"],
      ["--json", "machine-readable output"],
    ],
    examples: ["ratchet digest", "ratchet digest --thread <id>"],
    notes: ["Exits 1 when a worker fix or decision is outstanding."],
  },
  ci: {
    summary: "Report CI status for a run's commit, or HEAD.",
    usage: "ratchet ci [--run <id>] [--json]",
    flags: [
      ["--run <id>", "use this run's commit instead of HEAD"],
      ["--json", "machine-readable output"],
    ],
    examples: ["ratchet ci", "ratchet ci --run <id>"],
    notes: ["Uses an authenticated gh CLI and caches the answer per commit; unknown is not fatal."],
  },
  arch: {
    summary: "Check declared import boundaries and cycles.",
    usage: "ratchet arch [--json]",
    flags: [["--json", "machine-readable output"]],
    examples: ["ratchet arch"],
    notes: ["Not a design review: it enforces only architecture rules in .ratchet/config.json."],
  },
  merge: {
    summary: "Fast-forward the current branch when every incoming path is in scope.",
    usage:
      'ratchet merge [--session <id>] --branch <name> [--review-by <name> --verdict approved|changes-requested [--note "..."] [--review-ref "..."]] [--dry-run] [--json]',
    flags: [
      ["--branch <name>", "local or remote branch to fast-forward from (required)"],
      ["--session <id>", "resolve the live contract by session instead of the current pointer"],
      ["--review-by <name>", "attach an inline review to the provenance record"],
      ["--verdict <v>", "approved or changes-requested; changes-requested refuses the merge"],
      ["--note \"...\"", "review note, stored in the record"],
      ["--review-ref \"...\"", "review reference (URL, commit, or report)"],
      ["--dry-run", "print the plan and leave HEAD untouched"],
      ["--json", "machine-readable output"],
    ],
    examples: [
      "ratchet merge --branch feature --dry-run",
      'ratchet merge --branch feature --review-by "Ada" --verdict approved',
    ],
    notes: [
      "The working tree must be clean, the branch must fast-forward, and every incoming path must be inside the live contract scope.",
      "On success the record is written to .ratchet/runs/<id>/merge.json. A refused merge changes nothing.",
    ],
  },
  review: {
    summary: "Record an independent reviewer run's verdict beside the reviewer's contract.",
    usage:
      'ratchet review --work <run-id> --reviewer <run-id> --verdict pass|fail --reason "..." [--approach-hash <hash>] [--overwrite] [--json]',
    flags: [
      ["--work <run-id>", "the run whose work was reviewed (required)"],
      ["--reviewer <run-id>", "the read-only reviewer contract (required)"],
      ["--verdict pass|fail", "the decision; a fail is a valid record"],
      ["--reason \"...\"", "why the verdict was reached (required)"],
      ["--approach-hash <hash>", "optional pointer to the approach that was reviewed"],
      ["--overwrite", "replace an existing review.json for the reviewer run"],
      ["--json", "machine-readable output"],
    ],
    examples: [
      'ratchet review --work <work-run> --reviewer <reviewer-run> --verdict pass --reason "read every changed file"',
    ],
    notes: [
      "The reviewer must be a read-only contract at the reviewed head, with a different session from the work run.",
      "Every problem is printed in one refusal; the record lands in .ratchet/runs/<reviewer>/review.json.",
    ],
  },
  history: {
    summary: "Plan or apply retention for finished runs.",
    usage: "ratchet history [--apply] [--max-age-days N] [--max-bytes N] [--keep-done N] [--json]",
    flags: [
      ["--apply", "delete aged-out runs and compact old event logs (default is a dry run)"],
      ["--max-age-days N", "delete finished runs older than N days (default: no age limit)"],
      ["--max-bytes N", "byte budget for retained history in bytes (default: 10 MiB)"],
      ["--keep-done N", "keep the N newest done runs (default: 1)"],
      ["--json", "machine-readable plan and outcomes"],
    ],
    examples: [
      "ratchet history",
      "ratchet history --max-age-days 30 --max-bytes 5000000 --apply",
    ],
    notes: [
      "An unfinished run, the run named by .ratchet/current, and the newest done run are never touched.",
      "Each applied action is recorded in .ratchet/history.json.",
    ],
  },
  update: {
    summary: "Bring stale installed adapter copies up to the bundled files.",
    usage: "ratchet update [--dry-run] [--force] [--json]",
    flags: [
      ["--dry-run", "print the plan without writing"],
      ["--force", "replace a copy that does not look like a Ratchet file"],
      ["--json", "machine-readable plan and results"],
    ],
    examples: ["ratchet update --dry-run", "ratchet update"],
    notes: [
      "Acts by default, like install and uninstall; --dry-run is the preview.",
      "Restart the harness session after an update so it loads the new adapter.",
    ],
  },
  prompt: {
    summary: "Render the contract brief for a system prompt.",
    usage: "ratchet prompt [--session <id>] [--json]",
    flags: [
      ["--session <id>", "resolve the contract by session"],
      ["--json", "machine-readable output"],
    ],
    examples: ["ratchet prompt"],
  },
  guard: {
    summary: "Enforce one normalised tool event from stdin.",
    usage: "ratchet guard [--format claude|json]",
    flags: [["--format claude|json", "hook-specific output shape"]],
    examples: ['printf \'{"tool":"write","input":{"path":"src/a.ts"}}\' | ratchet guard'],
    notes: ["Exit 0 allows, exit 2 denies. The reason names the scope, budget, or rule."],
  },
  hook: {
    summary: "Handle a normalised lifecycle event from stdin.",
    usage: "ratchet hook [pre-commit]",
    flags: [["pre-commit", "audit staged paths and run the contract's verify commands"]],
    examples: ["ratchet hook", "ratchet hook pre-commit"],
  },
  "hook pre-commit": {
    summary: "Refuse staged paths outside scope, then run the verify commands.",
    usage: "ratchet hook pre-commit",
    flags: [],
    examples: ["ratchet hook pre-commit"],
    notes: ["Installs as the repo's pre-commit hook when ratchet install wires it."],
  },
  run: {
    summary: "Run one command under a contract the wrapper audits afterwards.",
    usage:
      'ratchet run [--goal "..."] [--scope "src/**"] [--verify "npm test"] [--require-clean] -- <command...>',
    flags: [
      ["--goal \"...\"", "what the run changes"],
      ["--scope <glob>", "write fence"],
      ["--verify <cmd>", "command that can fail"],
      ["--require-clean", "refuse a dirty tracked tree"],
    ],
    examples: ['ratchet run --goal "tests" --scope "src/**" --verify "npm test" -- npm test'],
    notes: ["The wrapper audits after the command exits; the guard still enforces during the run."],
  },
  sandbox: {
    summary: "Run one command behind the platform write fence.",
    usage: "ratchet sandbox -- <command...>",
    examples: ['ratchet sandbox -- npm test'],
    notes: ["Uses seatbelt on macOS and bubblewrap on Linux; native Windows has no backend."],
  },
  browser: {
    summary: "Lease a headless browser from the local supervisor, or inspect it.",
    usage: "ratchet browser <status|start|stop|serve|acquire|release|run|reap> [--json]",
    flags: [
      ["status", "report the supervisor and its leases; starts nothing"],
      ["start", "start the supervisor if it is absent"],
      ["stop", "stop the supervisor and release its leases"],
      ["serve", "run the supervisor in the foreground"],
      ["acquire", "create a lease and print its debugging address"],
      ["release <id>", "release one lease and remove its temporary profile"],
      ["run -- <command>", "lease a browser, run one command with its address, then release"],
      ["reap [--dry-run]", "close leases whose owner is gone or whose deadline passed"],
      ["--purpose \"...\"", "label the lease"],
      ["--owner-pid N", "process that owns an acquired lease (default: the caller's parent)"],
      ["--ttl-ms N", "lease lifetime before the grace period"],
      ["--json", "machine-readable output"],
    ],
    examples: [
      "ratchet browser run -- node scripts/render.mjs",
      "ratchet browser acquire --purpose \"layout test\"",
      "ratchet browser status --json",
    ],
    notes: [
      "The supervisor listens on a local socket under the user home; it never writes to the repository.",
      "It only kills and deletes browsers it created. Profiles outside its own root are report-only.",
    ],
  },
  check: {
    summary: "Run the contract's verification commands, or record an attestation, and save evidence.",
    usage:
      'ratchet check [--session <id>] [--timeout <ms>] | ratchet check --attest --by <who> --reason "..." [--session <id>]',
    flags: [
      ["--session <id>", "check that session's contract"],
      ["--timeout <ms>", "per-command timeout (default 120000)"],
      ["--attest", "record an attestation for a contract started with --attest"],
      ["--by <who>", "who reviewed the work (required with --attest)"],
      ["--reason \"...\"", "what was reviewed and why no command can judge it (required)"],
    ],
    examples: [
      "ratchet check",
      "ratchet check --session <id>",
      'ratchet check --attest --by "Ada" --reason "read every section against the brief"',
    ],
    notes: [
      "A failed check cannot be closed with done.",
      "An attestation is not a pass: it records a person and a reason, and it cannot replace a runnable command.",
    ],
  },
  done: {
    summary: "Close the contract after a passing check.",
    usage: "ratchet done [--session <id>] [--allow-unobserved \"why\"]",
    flags: [
      ["--session <id>", "close that session's contract"],
      ["--allow-unobserved \"why\"", "accept changed paths the guard never saw, as a recorded exception"],
    ],
    examples: ["ratchet done", "ratchet done --session <id>"],
    notes: ["Refuses without a passing check, or with changed paths outside scope."],
  },
  amend: {
    summary: "Re-baseline the locked check surface or requirements brief, on the record.",
    usage: 'ratchet amend [--session <id>] [--brief] --reason "..."',
    flags: [
      ["--session <id>", "the lead session"],
      ["--brief", "accept an intended .ratchet/requirements.md edit"],
      ["--reason \"...\"", "why the lock moved (required)"],
    ],
    examples: ['ratchet amend --reason "the parser test is part of the check surface now"'],
  },
  abandon: {
    summary: "Close a live or stranded run without claiming success, or clear a stale pointer.",
    usage: 'ratchet abandon --reason "..." [--run <id> | --session <id>]',
    flags: [
      ["--run <id>", "close one run, or clear the pointer when the run is already closed"],
      ["--session <id>", "close that session's contract"],
      ["--reason \"...\"", "why the run is closing (required)"],
    ],
    examples: [
      'ratchet abandon --run <id> --reason "superseded"',
      'ratchet abandon --run <id> --reason "stale pointer"  # finished run still on .ratchet/current',
    ],
  },
  approve: {
    summary: "Allow one operational hard rule for the lead's contract.",
    usage: 'ratchet approve [--session <id>] --rule force-push --reason "..."',
    flags: [
      ["--rule <name>", "force-push, hard-reset, or git-clean"],
      ["--session <id>", "the lead session"],
      ["--reason \"...\"", "why the rule is safe this time (required)"],
    ],
    examples: ['ratchet approve --rule force-push --reason "fresh public history"'],
  },
  audit: {
    summary: "Check every rule has a machine enforcer and a proof.",
    usage: "ratchet audit [--json]",
    flags: [["--json", "machine-readable output"]],
    examples: ["ratchet audit"],
    notes: ["A rule that nothing enforces is a wish, not a gate."],
  },
  doctor: {
    summary: "Check the harness install, hooks, trust, and sandbox backend.",
    usage: "ratchet doctor [--harness codex,claude,dsh|all]",
    flags: [["--harness <list>", "verify specific adapters (comma-separated, or all)"]],
    examples: ["ratchet doctor", "ratchet doctor --harness claude"],
  },
  sync: {
    summary: "Write the managed AGENTS.md block, optionally install hooks.",
    usage: "ratchet sync [--check] [--install]",
    flags: [
      ["--check", "report drift and exit 1"],
      ["--install", "add the OpenCode and git hooks"],
    ],
    examples: ["ratchet sync", "ratchet sync --check"],
  },
  install: {
    summary: "Install Ratchet adapters and skills for harnesses.",
    usage:
      "ratchet install [--harness pi,claude,opencode,t3,codex,dsh] [--user|--project] [--all] [--dry-run] [--yes]",
    flags: [
      ["--harness <list>", "adapters to install; omit to prompt in a terminal"],
      ["--user", "user-level locations only"],
      ["--project", "project-level locations only"],
      ["--all", "every detected harness"],
      ["--dry-run", "print the plan without writing"],
      ["--yes", "accept the plan non-interactively"],
    ],
    examples: ["ratchet install --harness claude,opencode --project --yes"],
    notes: ["No scope flag updates every location that already carries the harness's Ratchet files."],
  },
  uninstall: {
    summary: "Remove only the files Ratchet recorded installing.",
    usage: "ratchet uninstall [--harness ...] [--user|--project] [--dry-run]",
    flags: [
      ["--harness <list>", "adapters to remove"],
      ["--user|--project", "limit to one scope"],
      ["--dry-run", "print the plan without removing"],
    ],
    examples: ["ratchet uninstall --harness claude --project"],
  },
  status: {
    summary: "Resume view: contract facts, live contract ids, stranded run ids, and install state.",
    usage: "ratchet status [--session <id>]",
    flags: [["--session <id>", "resolve one session's contract"]],
    examples: ["ratchet status", "ratchet status --session <id>"],
    notes: [
      "Prints goal, scope, verify command, remaining budget, every live contract id, and every stranded run id.",
      "The sandbox line says on, off, or unproven from the run's recorded decisions. A backend on PATH is not proof that it acted.",
    ],
  },
  disable: {
    summary: "Turn the guard off with a recorded reason.",
    usage: 'ratchet disable --reason "..."',
    flags: [["--reason \"...\"", "why the guard is off (required)"]],
    examples: ['ratchet disable --reason "debugging a false denial"'],
  },
  enable: {
    summary: "Turn the guard back on.",
    usage: "ratchet enable",
    examples: ["ratchet enable"],
  },
  help: {
    summary: "Show general usage or help for one command.",
    usage: "ratchet help [command [subcommand]]",
    examples: ["ratchet help", "ratchet help task start", "ratchet status --help"],
    notes: ["A command also answers --help: ratchet task start --help"],
  },
  version: {
    summary: "Print the Ratchet version.",
    usage: "ratchet version",
    examples: ["ratchet version"],
  },
};

const HELP_ALIASES = new Map([
  ["start", "task start"],
  ["bind", "task bind"],
  ["escalate", "task escalate"],
  ["rescope", "task rescope"],
]);

function helpKey(tokens) {
  const first = tokens[0];
  if (!first) return "";
  if (first === "task") {
    if (!tokens[1]) return "task";
    return COMMAND_HELP[`task ${tokens[1]}`] ? `task ${tokens[1]}` : null;
  }
  if (first === "hook" && tokens[1] === "pre-commit") return "hook pre-commit";
  if (COMMAND_HELP[first]) return first;
  return HELP_ALIASES.get(first) ?? null;
}

function renderCommandHelp(key) {
  const entry = COMMAND_HELP[key];
  const lines = [`ratchet ${key} - ${entry.summary}`, "", "usage:", `  ${entry.usage}`];
  if (entry.flags?.length) {
    lines.push("", "flags:");
    for (const [flag, description] of entry.flags) {
      lines.push(`  ${flag.padEnd(18)} ${description}`);
    }
  }
  if (entry.examples?.length) {
    lines.push("", "examples:");
    for (const example of entry.examples) lines.push(`  ${example}`);
  }
  if (entry.notes?.length) {
    lines.push("", "notes:");
    for (const note of entry.notes) lines.push(`  ${note}`);
  }
  return lines.join("\n");
}

function usage() {
  out(`ratchet - contract-enforced agent workflow

usage:
  ratchet help [command [subcommand]]        # per-command help, or this list
  ratchet init [--force]
  ratchet brief [--init] [--check] [--from <file>] [--force]  # requirements intake
  ratchet task start [--session <id>] [--user] --role coder --goal "..." --scope "src/**" [--scope "tests/**"] [--max-files N] [--max-writes N] [--verify "npm test" | --attest] [--require-brief] [--require-clean] [--pstack] [--bend] [--force]
  ratchet task start --role deploy --goal "ship main" --verify "gh run watch"
  ratchet task status [--session <id>]
  ratchet task bind --session <child-id> [--run <id> | --lead <session-id>]
  ratchet task escalate --max-writes N --reason "..."
  ratchet task rescope --add "glob" --reason "..."
  ratchet report [--session <id>] [--json]    # allow/deny trail for the current run
  ratchet evidence [--run <id> | --session <id>] [--ci] [--json]  # the run certificate: checks, changes, exceptions
  ratchet digest [--limit N] [--thread <id>] [--root <path>] [--ci] [--json]  # rollup per project, optionally one thread
  ratchet ci [--run <id>] [--json]            # on-demand CI status for the run's commit, or HEAD
  ratchet arch [--json]                       # declared import boundaries and cycles
  ratchet prompt [--session <id>] [--json]    # contract brief for the system prompt
  ratchet guard [--format claude|json]        # JSON event on stdin
  ratchet hook                                # normalized lifecycle event on stdin
  ratchet hook pre-commit                     # staged paths vs contract scope, then verify
  ratchet run [--goal "..."] [--scope "src/**"] [--verify "npm test"] [--require-clean] -- <command...>
  ratchet browser status|start|stop|serve|acquire|release|run|reap [--json]  # local browser lease supervisor
  ratchet check [--session <id>] [--timeout 120000]
  ratchet check --attest --by <who> --reason "..." [--session <id>]
  ratchet done [--session <id>]
  ratchet amend [--session <id>] [--brief] --reason "..."  # re-baseline the locked check surface or requirements brief, on the record
  ratchet abandon --reason "..." [--run <id> | --session <id>]  # close a live or stranded run, or clear a stale pointer
  ratchet approve [--session <id>] --rule force-push --reason "..."  # allow one operational hard rule, on the record
  ratchet audit [--json]
  ratchet doctor [--harness codex,claude,dsh|all]
  ratchet sync [--check] [--install]
  ratchet install [--harness pi,claude,opencode,t3,codex,dsh] [--user|--project] [--all] [--dry-run] [--yes]
  ratchet uninstall [--harness ...] [--dry-run]
  ratchet update [--dry-run] [--force] [--json]  # bring stale installed adapter copies up to date
  ratchet merge --branch <name> [--dry-run] [--json]  # fast-forward only when every incoming path is in the contract scope
  ratchet review --work <run> --reviewer <run> --verdict pass|fail --reason "..." [--overwrite] [--json]
  ratchet history [--apply] [--max-age-days N] [--max-bytes N] [--keep-done N] [--json]  # retention plan; --apply acts
  ratchet status [--session <id>]
  ratchet disable --reason "..."
  ratchet enable

sessions: a contract is a thread boundary. --session binds it to one harness
session; task bind attaches a worker session to the lead's contract. --force
replaces the caller's own contract, never another session's. A repo root allows
one writer contract at a time; start a second writer in its own worktree.
Read-only contracts may share a checkout. A user root keeps manual and session
contracts coexisting.

verify: a non-read-only contract needs a command that can fail. true, :, echo,
printf, exit 0, and whitespace are refused. Read-only contracts are exempt.
brief:  --require-brief locks .ratchet/requirements.md by hash; accept an
intended edit with: ratchet amend --brief --reason "..."

layers: code > types > lint > CI > tests > prose. A rule that nothing enforces is a wish.`);
}

const argv = process.argv.slice(2);
const args = parseArgs(argv);
const cmd = args.positional.shift();

if (args.has("version") || cmd === "version") {
  const pkg = readJson(path.join(import.meta.dirname, "..", "package.json"), {});
  out(`ratchet ${pkg.version ?? "0.0.0"}`);
  process.exit(0);
}
if (args.has("help") || cmd === "help") {
  const tokens = cmd === "help" ? args.positional : cmd ? [cmd, ...args.positional] : [];
  const key = helpKey(tokens);
  if (key === null) {
    process.stderr.write(`unknown help topic: ${tokens.join(" ")}\nRun: ratchet help\n`);
    process.exit(1);
  }
  if (key) out(renderCommandHelp(key));
  else usage();
  process.exit(0);
}
if (!cmd) {
  usage();
  process.exit(0);
}

switch (cmd) {
  case "init":
    commandInit(args);
    break;
  case "brief":
    await commandBrief(args);
    break;
  case "task":
    commandTask(args);
    break;
  case "prompt":
    commandPrompt(args);
    break;
  case "report":
    commandReport(args);
    break;
  case "evidence":
    commandEvidence(args);
    break;
  case "digest":
    commandDigest(args);
    break;
  case "ci":
    commandCi(args);
    break;
  case "arch":
    commandArch(args);
    break;
  case "merge":
    commandMerge(args);
    break;
  case "review":
    commandReview(args);
    break;
  case "history":
    commandHistory(args);
    break;
  case "update":
    commandUpdate(args);
    break;
  case "guard":
    commandGuard(args);
    break;
  case "hook":
    commandHook(args);
    break;
  case "run":
    commandRun(args);
    break;
  case "sandbox":
    commandSandbox(args);
    break;
  case "browser":
    await commandBrowser(args);
    break;
  case "check":
    commandCheck(args);
    break;
  case "done":
    commandDone(args);
    break;
  case "amend":
    commandAmend(args);
    break;
  case "abandon":
    commandAbandon(args);
    break;
  case "approve":
    commandApprove(args);
    break;
  case "audit":
    commandAudit(args);
    break;
  case "doctor":
    commandDoctor(args);
    break;
  case "sync":
    commandSync(args);
    break;
  case "install":
    await commandInstall(args);
    break;
  case "uninstall":
    commandUninstall(args);
    break;
  case "enable":
    commandEnable();
    break;
  case "disable":
    commandDisable(args);
    break;
  case "status":
    commandStatus(args);
    break;
  default:
    usage();
    process.exit(1);
}

// @ts-check
import { createHash } from "node:crypto";
import path from "node:path";
import { slug, writeJson } from "./fsx.mjs";
import { lockCheckSurface } from "./check-surface.mjs";
import { withStateLock } from "./lock.mjs";
import { isUserRoot } from "./roots.mjs";
import { quote as shellQuote } from "./sandbox.mjs";
import {
  contractSessions,
  createContract,
  isWriterContract,
  liveRuns,
  loadConfig,
  loadRunForSession,
  runDir,
  saveContract,
} from "./contract.mjs";
import { listSkills } from "./skills.mjs";
import { verifyProblem } from "./verify.mjs";

export const DEFAULT_AUTO = {
  enabled: true,
  profile: "general",
  role: "coder",
  scope: ["**"],
  deny: [],
  routes: [],
  gates: [],
  maxFiles: 40,
  maxWrites: 120,
};

function sha256(value) {
  return createHash("sha256").update(String(value)).digest("hex");
}

function asArray(value) {
  if (Array.isArray(value)) return value.filter((item) => typeof item === "string" && item);
  if (typeof value === "string" && value) return [value];
  return [];
}

function positiveInt(value, fallback) {
  const n = Number(value);
  return Number.isInteger(n) && n > 0 ? n : fallback;
}

/** The repo owns the auto policy. Missing `auto` means the old manual flow. */
export function autoPolicy(root, config = loadConfig(root)) {
  if (!config?.auto || config.auto.enabled !== true) return null;
  const auto = { ...DEFAULT_AUTO, ...config.auto };
  const scope = asArray(auto.scope);
  return {
    ...auto,
    profile: typeof auto.profile === "string" && auto.profile.trim() ? auto.profile.trim() : DEFAULT_AUTO.profile,
    scope: scope.length ? scope : DEFAULT_AUTO.scope,
    deny: [...asArray(config.defaults?.deny), ...asArray(auto.deny)],
    routes: Array.isArray(auto.routes) ? auto.routes : DEFAULT_AUTO.routes,
    gates: [
      ...(Array.isArray(config.gates) ? config.gates : []),
      ...(Array.isArray(auto.gates) ? auto.gates : []),
    ],
    maxFiles: positiveInt(auto.maxFiles, DEFAULT_AUTO.maxFiles),
    maxWrites: positiveInt(auto.maxWrites, DEFAULT_AUTO.maxWrites),
    verify: asArray(auto.verify).length ? asArray(auto.verify) : (config.checks ?? []).map((check) => check.cmd),
  };
}

function routeTable(routes, fallbackProfile) {
  const table = [];
  for (const route of Array.isArray(routes) ? routes : []) {
    if (!route || typeof route !== "object") continue;
    const match = asArray(route.match).map((term) => term.trim()).filter(Boolean);
    if (!match.length) continue;
    table.push({
      match,
      profile: typeof route.profile === "string" && route.profile.trim() ? route.profile.trim() : fallbackProfile,
      skills: asArray(route.skills),
      gates: Array.isArray(route.gates) ? route.gates.filter((gate) => gate && typeof gate === "object") : [],
    });
  }
  return table;
}

/** Every term must appear. A route table is the explicit, high-precision stage. */
function matchRoute(table, prompt) {
  const haystack = prompt.toLowerCase();
  for (const route of table) {
    if (route.match.every((term) => haystack.includes(term.toLowerCase()))) return route;
  }
  return null;
}

/** Names become metadata only. A named skill that is not installed keeps a null path so the gap is visible. */
function skillMetadata(root, config, names) {
  const requested = [...new Set(names)];
  if (!requested.length) return [];
  const registry = new Map(listSkills(root, config).map((skill) => [skill.name, skill]));
  return requested.map((name) => {
    const skill = registry.get(name);
    return skill
      ? { name: skill.name, path: skill.path, description: skill.description }
      : { name, path: null, description: null };
  });
}

// The roles that inspect instead of edit. They mirror `task start`, where a
// reviewer/scout/researcher contract is read-only even without the flag.
const READ_ONLY_ROLES = new Set(["reviewer", "scout", "researcher"]);

function autoRole(auto) {
  return String(auto.role || "coder");
}

/** True when this auto policy creates a contract that would claim the index. */
function autoWrites(auto) {
  const role = autoRole(auto);
  return !READ_ONLY_ROLES.has(role) && role !== "deploy";
}

/**
 * A prompt has no flags, so a policy with no runnable check cannot become a
 * contract. Share `verifyProblem` with `task start` instead of copying its
 * rule, so the two admission paths cannot drift. Read-only is exempt in both.
 * An attestation is a deliberate declaration the router cannot make for the
 * user, so the hint names it as a manual alternative.
 */
function checkRefusalHint(problem, role = "coder") {
  const deploy = role === "deploy";
  const first =
    problem.kind === "noop"
      ? `REFUSED: auto routing found a check that cannot fail: ${problem.noop.map((cmd) => `"${cmd}"`).join(", ")}`
      : "REFUSED: auto routing found no check that can fail.";
  return [
    first,
    deploy
      ? "A deploy contract needs a runnable check for the deployed commit; an attestation cannot prove a push reached CI."
      : "A non-read-only contract must run at least one command that can fail.",
    "A contract without a command that can fail certifies nothing.",
    "Add a check to .ratchet/config.json, then retry the prompt.",
    deploy
      ? 'or start the deploy yourself: ratchet task start --role deploy --goal "..." --verify "<command that fails on a red CI>"'
      : 'or start the contract yourself: ratchet task start --role coder --goal "..." --scope "src/**" --verify "<command that can fail>"',
    ...(deploy
      ? []
      : [
          "If no command can judge this work (a document, a design review), declare an attested check:",
          '  ratchet task start --attest --role coder --goal "..." --scope "docs/**"',
        ]),
    "Read-only auto policies are exempt, as they are in task start.",
  ].join("\n");
}

/** A concrete sibling checkout a second writer can move to. */
export function writerWorktreeHint(root, contract) {
  const base = path.basename(root) || "repo";
  const lead = contract?.session_id === undefined || contract?.session_id === null
    ? ""
    : String(contract.session_id).trim();
  const label = slug(lead || contract?.goal || contract?.id || "task", 24);
  const target = path.join(path.dirname(root), `${base}-${label}`);
  const branch = `ratchet/${label}`;
  return [
    `  git worktree add ${shellQuote(target)} -b ${shellQuote(branch)}`,
    `  cd ${shellQuote(target)} && ratchet init && ratchet task start ...`,
  ].join("\n");
}

/**
 * One refusal for every writer admission path: `task start` and the prompt
 * route. The facts are the same, so the two callers cannot drift.
 */
export function writerConflictHint(root, contract, sessionId = null) {
  const lead = contract?.session_id === undefined || contract?.session_id === null
    ? ""
    : String(contract.session_id).trim();
  return [
    `REFUSED: ${contract.id} is already writing in this checkout.`,
    `A repo root has one shared index and staging area; a second writer contract would race it (${contract.goal}).`,
    "Use a separate worktree for the new contract:",
    writerWorktreeHint(root, contract),
    ...(sessionId
      ? [`or attach this session to it: ratchet task bind --session ${sessionId} --run ${contract.id}`]
      : []),
    `or finish the live writer: ratchet done${lead ? ` --session ${lead}` : ""}`,
    `or close it: ratchet abandon --run ${contract.id} --reason "..."`,
  ];
}

/**
 * Create a contract from a prompt only when the repo opted in with
 * `auto.enabled`. The prompt is hashed; its text never reaches the contract.
 *
 * A prompt is a start like any other: it may not create a second writer in a
 * repo checkout. The read, the decision, and the save all run under the state
 * lock, because two prompts that both see "no writer" used to both create one.
 * A live writer returns a hint instead of a contract, so the session can bind
 * or move to its own worktree before its first write is refused.
 */
export function routePrompt(root, event) {
  const sessionId = event.session_id === undefined || event.session_id === null
    ? ""
    : String(event.session_id).trim();
  const existing = loadRunForSession(root, event.session_id);
  // Only a contract bound to this session is this session's own boundary. The
  // manual fallback belongs to the CLI; adopting it for a prompt would skip
  // the auto policy (a deploy with no write scope, a writer with no check).
  if (existing && contractSessions(existing).includes(sessionId)) {
    return { contract: existing, created: false, route: null };
  }

  const config = loadConfig(root);
  const auto = autoPolicy(root, config);
  if (!auto) return { contract: null, created: false, route: null, reason: "auto contract disabled" };
  const prompt = typeof event.prompt === "string" ? event.prompt.trim() : "";
  if (!prompt) return { contract: null, created: false, route: null, reason: "empty prompt" };

  const role = autoRole(auto);
  const writer = autoWrites(auto);
  const readOnly = READ_ONLY_ROLES.has(role);
  const deploy = role === "deploy";
  const userRoot = isUserRoot(root);
  const promptHash = sha256(prompt);
  const matched = matchRoute(routeTable(auto.routes, auto.profile), prompt);
  const profile = matched?.profile ?? auto.profile;
  const skills = skillMetadata(root, config, matched?.skills ?? []);
  // A deploy pushes commits and cannot edit files. `task start` refuses a
  // --scope for it and clears its gates, so the default `**` scope must not
  // reach the contract: it would let a deploy session edit anything.
  const gates = deploy ? [] : [...(matched?.gates ?? []), ...auto.gates];
  const artifactScope = gates
    .map((gate) => gate?.artifact)
    .filter((artifact) => typeof artifact === "string" && artifact);
  const scope = deploy ? [] : [...new Set([...auto.scope, ...artifactScope])];
  const verifyGap = readOnly ? null : verifyProblem(auto.verify);
  const checkSurface = lockCheckSurface(root, auto.verify);

  return withStateLock(root, () => {
    // Another prompt may have created or bound this session while this one was
    // hashing. Re-read inside the lock so the answer is the saved state.
    const raced = loadRunForSession(root, event.session_id);
    if (raced && contractSessions(raced).includes(sessionId)) {
      return { contract: raced, created: false, route: null };
    }

    const live = liveRuns(root);
    if (writer && !userRoot) {
      const blocker = live.find(
        (contract) => isWriterContract(contract) && !contractSessions(contract).includes(sessionId),
      );
      if (blocker) {
        return {
          contract: null,
          created: false,
          route: null,
          reason: `another writer is live: ${blocker.id}`,
          hint: writerConflictHint(root, blocker, sessionId).join("\n"),
        };
      }
    }

    if (verifyGap) {
      return {
        contract: null,
        created: false,
        route: null,
        reason: verifyGap.kind === "noop" ? "a check that cannot fail" : "no check that can fail",
        hint: checkRefusalHint(verifyGap, role),
      };
    }

    const contract = createContract(root, {
      goal: `auto task ${promptHash.slice(0, 8)}`,
      role,
      profile,
      skills,
      readOnly,
      scope,
      deny: auto.deny,
      gates,
      maxFiles: auto.maxFiles,
      maxWrites: auto.maxWrites,
      verify: auto.verify,
      checkSurface,
    });
    contract.harness = event.harness;
    contract.session_id = event.session_id;
    contract.auto = true;
    // A user root stays shared: a prompt from a session must not take the CLI
    // fallback away from a live manual contract.
    const manualLive = live.some((run) => !String(run.session_id ?? "").trim());
    saveContract(root, contract, { pointer: !(userRoot && sessionId && manualLive) });

    const route = {
      version: 1,
      prompt_sha256: promptHash,
      prompt_length: prompt.length,
      harness: event.harness,
      session_id: event.session_id,
      profile,
      decision: matched ? "route" : "default",
      readOnly,
      skills,
      matched: matched?.match ?? [],
      policy: {
        profile,
        scope,
        skills: skills.map((skill) => skill.name),
        maxFiles: auto.maxFiles,
        maxWrites: auto.maxWrites,
        verify: auto.verify,
        gates: gates.map((gate) => gate?.artifact).filter(Boolean),
      },
      policy_sha256: sha256(JSON.stringify(auto)),
      created_at: new Date().toISOString(),
    };
    writeJson(path.join(runDir(root, contract.id), "route.json"), route);
    return { contract, created: true, route };
  });
}

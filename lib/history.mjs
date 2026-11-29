// @ts-check
import fs from "node:fs";
import path from "node:path";
import { currentId, runDir, runsDir } from "./contract.mjs";
import { readJson, readText, stateDir, toPosix, writeJson, writeText } from "./fsx.mjs";
import { withStateLock } from "./lock.mjs";

/**
 * Run history retention. Scans `.ratchet/runs`, reports the age and size of
 * every run, and plans two kinds of work on finished runs:
 *
 *   - age: delete a run whose finish time is older than `maxAgeDays`;
 *   - compact: replace a run's `events.jsonl` with a small `compact.json`
 *     summary when the retained history is over `maxBytes`.
 *
 * Deleting is age-only. Size pressure compacts and, if that cannot reach the
 * budget, reports the residual; it never removes a run.
 *
 * Safety rules:
 *   - an unfinished run is never touched;
 *   - the run named by `.ratchet/current` is never touched;
 *   - the newest done run is never touched, and `keepDone` may widen that set;
 *   - planning is read-only, and `applyHistory` does nothing unless called
 *     with `{ apply: true }`;
 *   - apply is not a licence to act on an old plan: under the state lock, it
 *     rechecks every rule against the store as it is now, immediately before
 *     each action, and skips a run that a rule no longer selects. Protection
 *     is re-ranked, a remove must still be past the age limit, and a compact
 *     must still be needed by the byte budget.
 *
 * Every applied action is recorded in `.ratchet/history.json` with the reason,
 * the files removed, and the bytes reclaimed.
 */

export const HISTORY_VERSION = 1;
export const DEFAULT_POLICY = Object.freeze({
  // Aging is opt-in: no age limit means `apply` never deletes by default.
  maxAgeDays: null,
  maxBytes: 10 * 1024 * 1024,
  keepDone: 1,
  minCompactBytes: 16 * 1024,
});
const RECORD_VERSION = 1;
const MAX_RECORDS = 200;
const DAY_MS = 86_400_000;

export function historyFile(root) {
  return path.join(stateDir(root), "history.json");
}

/** Read the retention record, newest first. Missing or unreadable means none. */
export function readHistoryRecord(root) {
  const value = readJson(historyFile(root), null);
  return Array.isArray(value?.entries) ? value.entries : [];
}

function policyNumber(name, value, fallback, options = {}) {
  const { nullable = true, min = 0 } = options;
  if (value === undefined) return fallback;
  if (value === null && nullable) return null;
  const n = Number(value);
  if (!Number.isFinite(n) || n < min) {
    throw new TypeError(`history: ${name} must be a number >= ${min}${nullable ? " or null" : ""}`);
  }
  return n;
}

/** Merge a caller's policy over the defaults. Null disables age or size. */
export function resolvePolicy(policy = {}) {
  const input = policy && typeof policy === "object" ? policy : {};
  return {
    maxAgeDays: policyNumber("maxAgeDays", input.maxAgeDays, DEFAULT_POLICY.maxAgeDays),
    maxBytes: policyNumber("maxBytes", input.maxBytes, DEFAULT_POLICY.maxBytes),
    keepDone: Math.floor(
      policyNumber("keepDone", input.keepDone, DEFAULT_POLICY.keepDone, { nullable: false, min: 1 }),
    ),
    minCompactBytes: Math.floor(
      policyNumber("minCompactBytes", input.minCompactBytes, DEFAULT_POLICY.minCompactBytes, {
        nullable: false,
        min: 0,
      }),
    ),
  };
}

function resolveNow(value) {
  if (value === undefined) return Date.now();
  const time =
    value instanceof Date ? value.getTime() : typeof value === "number" ? value : Date.parse(String(value));
  if (!Number.isFinite(time)) throw new TypeError("history: now must be a Date, epoch milliseconds, or an ISO string");
  return time;
}

function isoOrNull(value) {
  const time = Date.parse(String(value ?? ""));
  return Number.isFinite(time) ? new Date(time).toISOString() : null;
}

function mtimeIso(dir) {
  try {
    return new Date(fs.statSync(dir).mtimeMs).toISOString();
  } catch {
    return null;
  }
}

function treeStats(dir) {
  let bytes = 0;
  let files = 0;
  let entries;
  try {
    entries = fs.readdirSync(dir, { withFileTypes: true });
  } catch {
    return { bytes, files };
  }
  for (const entry of entries) {
    const full = path.join(dir, entry.name);
    if (entry.isSymbolicLink()) continue;
    if (entry.isDirectory()) {
      const sub = treeStats(full);
      bytes += sub.bytes;
      files += sub.files;
    } else if (entry.isFile()) {
      try {
        bytes += fs.lstatSync(full).size;
        files += 1;
      } catch {
        // A file that vanished between readdir and stat is simply not counted.
      }
    }
  }
  return { bytes, files };
}

/** Relative file names under a run directory, sorted. The list is capped. */
function fileNames(dir, base = dir, out = [], limit = 200) {
  let entries;
  try {
    entries = fs.readdirSync(dir, { withFileTypes: true });
  } catch {
    return out;
  }
  for (const entry of entries) {
    if (out.length >= limit) {
      if (out[out.length - 1] !== "...") out.push("...");
      break;
    }
    const full = path.join(dir, entry.name);
    if (entry.isSymbolicLink()) continue;
    if (entry.isDirectory()) fileNames(full, base, out, limit);
    else if (entry.isFile()) out.push(toPosix(path.relative(base, full)));
  }
  return out;
}

/** Relative file names under a run directory, sorted. */
function listFiles(dir) {
  return fileNames(dir).sort();
}

/** A direct child of the runs directory: no traversal and never a symlink. */
function safeRunDir(root, id) {
  const base = path.resolve(runsDir(root));
  const dir = path.resolve(base, String(id));
  if (path.dirname(dir) !== base) return null;
  try {
    const stat = fs.lstatSync(dir);
    return stat.isDirectory() && !stat.isSymbolicLink() ? dir : null;
  } catch {
    return null;
  }
}

function formatBytes(bytes) {
  if (bytes >= 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(1)} MiB`;
  if (bytes >= 1024) return `${(bytes / 1024).toFixed(1)} KiB`;
  return `${bytes} bytes`;
}

function ageDays(time, now) {
  if (!time) return null;
  return Math.floor(Math.max(0, now - Date.parse(time)) / DAY_MS);
}

/** Run ids under the store. Only a plain directory can be a run. */
function runIds(root) {
  let entries = [];
  try {
    entries = fs.readdirSync(runsDir(root), { withFileTypes: true });
  } catch {
    entries = [];
  }
  return entries
    .filter((entry) => entry.isDirectory() && !entry.isSymbolicLink())
    .map((entry) => entry.name);
}

/**
 * One run's identity and lifecycle facts, without walking its files.
 * `scanHistory` adds sizes on top; the act-time recheck needs only these facts,
 * so both read the store the same way.
 */
function readRun(root, id, current, now) {
  const dir = runDir(root, id);
  const contract = readJson(path.join(dir, "contract.json"), null);
  if (!contract || contract.version !== 1) return null;
  const finished = fs.existsSync(path.join(dir, "result.json"));
  const result = finished ? readJson(path.join(dir, "result.json"), null) : null;
  const createdAt = isoOrNull(contract.createdAt) ?? mtimeIso(dir);
  const finishedAt = finished ? (isoOrNull(result?.finishedAt) ?? createdAt) : null;
  const ageAt = finished ? finishedAt : createdAt;
  return {
    id,
    goal: typeof contract.goal === "string" ? contract.goal : null,
    role: typeof contract.role === "string" ? contract.role : null,
    createdAt,
    finishedAt,
    finished,
    verdict: finished ? String(result?.verdict ?? "unknown") : "open",
    compacted: fs.existsSync(path.join(dir, "compact.json")),
    live: !finished || id === current,
    protectedReason: null,
    latestDone: false,
    keptDone: false,
    ageFrom: finished ? "finished" : "created",
    ageAt,
    ageDays: ageDays(ageAt, now),
  };
}

/**
 * The rule that keeps a plan away from a run, if any. Rank protects the newest
 * done run and `keepDone` widens that set; state protects current and open runs.
 */
function protectionReason(run, current, latestDone, keptDone) {
  if (!run.finished) return run.id === current ? "current (unfinished)" : "unfinished";
  if (run.id === current) return "current";
  if (run.id === latestDone) return "latest done";
  if (keptDone.has(run.id)) return "kept done";
  return null;
}

/**
 * Mark each run with the rule that protects it. Planning and the act-time
 * recheck both call this, so they cannot drift apart about what protection is.
 */
function applyProtection(runs, current, policy) {
  const done = runs
    .filter((run) => run.finished && run.verdict === "done")
    .sort((a, b) => String(b.finishedAt ?? "").localeCompare(String(a.finishedAt ?? "")) || b.id.localeCompare(a.id));
  const latestDone = done[0]?.id ?? null;
  const keptDone = new Set(done.slice(0, policy.keepDone).map((run) => run.id));
  for (const run of runs) {
    run.latestDone = run.id === latestDone;
    run.keptDone = keptDone.has(run.id);
    run.protectedReason = protectionReason(run, current, latestDone, keptDone);
  }
}

/**
 * Whether the size policy may compact this run. Planning and the act-time
 * recheck both call this, so they cannot drift apart about eligibility.
 */
function compactable(run, root, policy) {
  return (
    run.finished &&
    !run.compacted &&
    run.bytes >= policy.minCompactBytes &&
    fs.existsSync(path.join(runDir(root, run.id), "events.jsonl"))
  );
}

/**
 * Everything the store holds, newest first. A run is finished when its
 * `result.json` exists; its verdict says whether it was done, abandoned, or
 * failed. `protectedReason` names the rule that keeps a plan away from it.
 */
export function scanHistory(root, options = {}) {
  const now = resolveNow(options.now);
  const policy = resolvePolicy(options.policy);
  const current = currentId(root);

  const runs = [];
  for (const id of runIds(root)) {
    const run = readRun(root, id, current, now);
    if (!run) continue;
    const stats = treeStats(path.join(runsDir(root), id));
    runs.push({ ...run, bytes: stats.bytes, files: stats.files });
  }

  runs.sort((a, b) => String(b.createdAt ?? "").localeCompare(String(a.createdAt ?? "")) || b.id.localeCompare(a.id));
  applyProtection(runs, current, policy);

  const finishedRuns = runs.filter((run) => run.finished);
  const finishedTimes = finishedRuns.map((run) => run.finishedAt).filter(Boolean).sort();
  return {
    version: HISTORY_VERSION,
    root: path.resolve(root),
    scannedAt: new Date(now).toISOString(),
    policy,
    totals: {
      runs: runs.length,
      finished: finishedRuns.length,
      open: runs.length - finishedRuns.length,
      done: runs.filter((run) => run.verdict === "done").length,
      abandoned: runs.filter((run) => run.verdict === "abandoned").length,
      failed: runs.filter((run) => run.verdict === "failed").length,
      live: runs.filter((run) => run.live).length,
      compacted: runs.filter((run) => run.compacted).length,
      bytes: runs.reduce((sum, run) => sum + run.bytes, 0),
      finishedBytes: finishedRuns.reduce((sum, run) => sum + run.bytes, 0),
      oldestFinishedAt: finishedTimes[0] ?? null,
      newestFinishedAt: finishedTimes[finishedTimes.length - 1] ?? null,
    },
    runs,
  };
}

/**
 * A read-only plan: which finished runs age out, which ones compact to keep
 * the retained history under the byte budget, and which runs a rule protects.
 */
export function planHistory(root, options = {}) {
  const scan = scanHistory(root, options);
  const { policy } = scan;
  const now = Date.parse(scan.scannedAt);
  const actions = [];
  const removing = new Set();

  if (policy.maxAgeDays !== null) {
    const oldestFirst = [...scan.runs].sort(
      (a, b) => String(a.ageAt ?? "9999").localeCompare(String(b.ageAt ?? "9999")),
    );
    for (const run of oldestFirst) {
      if (!run.finished || run.protectedReason || removing.has(run.id)) continue;
      if (!run.ageAt) continue;
      const age = Math.max(0, now - Date.parse(run.ageAt));
      if (age <= policy.maxAgeDays * DAY_MS) continue;
      const dir = runDir(root, run.id);
      actions.push({
        run: run.id,
        action: "remove",
        reason: `finished ${(age / DAY_MS).toFixed(1)} day(s) ago, older than the ${policy.maxAgeDays}-day limit`,
        bytes: run.bytes,
        removed: listFiles(dir),
        finishedAt: run.finishedAt,
      });
      removing.add(run.id);
    }
  }

  const remaining = scan.runs.filter((run) => run.finished && !removing.has(run.id));
  let beforeBytes = remaining.reduce((sum, run) => sum + run.bytes, 0);
  let estimatedBytes = beforeBytes;
  let budget = { limit: null, beforeBytes: null, estimatedBytes: null, overBudget: false, residualBytes: 0 };

  if (policy.maxBytes !== null) {
    const candidates = remaining
      .filter((run) => !run.protectedReason && compactable(run, root, policy))
      .sort((a, b) => String(a.ageAt ?? "").localeCompare(String(b.ageAt ?? "")) || a.id.localeCompare(b.id));

    for (const run of candidates) {
      if (estimatedBytes <= policy.maxBytes) break;
      const eventsFile = path.join(runDir(root, run.id), "events.jsonl");
      let eventsBytes = 0;
      try {
        eventsBytes = fs.statSync(eventsFile).size;
      } catch {
        continue;
      }
      if (eventsBytes <= 0) continue;
      actions.push({
        run: run.id,
        action: "compact",
        reason: `finished history is ${formatBytes(estimatedBytes)}, over the ${formatBytes(
          policy.maxBytes,
        )} limit; compacting the oldest finished run`,
        bytes: eventsBytes,
        removed: ["events.jsonl"],
        added: ["compact.json"],
        finishedAt: run.finishedAt,
      });
      estimatedBytes -= eventsBytes;
    }
    budget = {
      limit: policy.maxBytes,
      beforeBytes,
      estimatedBytes,
      overBudget: estimatedBytes > policy.maxBytes,
      residualBytes: estimatedBytes > policy.maxBytes ? estimatedBytes - policy.maxBytes : 0,
    };
  } else {
    // The untouched total is still useful in a size report.
    budget.beforeBytes = beforeBytes;
  }

  return {
    version: HISTORY_VERSION,
    root: scan.root,
    plannedAt: scan.scannedAt,
    policy,
    totals: scan.totals,
    protected: scan.runs
      .filter((run) => run.protectedReason)
      .map((run) => ({ run: run.id, reason: run.protectedReason })),
    actions,
    estimatedBytes: actions.reduce((sum, action) => sum + action.bytes, 0),
    budget,
  };
}

/**
 * Replace an event log with a summary that keeps the counts and time span but
 * not the payloads. A single malformed line is counted, not fatal; the bytes
 * still describe what is being removed.
 */
function summarizeEvents(file) {
  let text = "";
  try {
    text = fs.readFileSync(file, "utf8");
  } catch {
    return null;
  }
  const lines = text.split("\n").filter(Boolean);
  const summary = {
    total: lines.length,
    parsed: 0,
    unparsed: 0,
    allow: 0,
    deny: 0,
    unresolved: 0,
    firstAt: null,
    lastAt: null,
    bytes: Buffer.byteLength(text),
  };
  let first = null;
  let last = null;
  for (const line of lines) {
    let event;
    try {
      event = JSON.parse(line);
      summary.parsed += 1;
    } catch {
      summary.unparsed += 1;
      continue;
    }
    if (event?.decision === "allow") summary.allow += 1;
    else if (event?.decision === "deny") summary.deny += 1;
    if (event?.unresolved) summary.unresolved += 1;
    const at = Date.parse(String(event?.at ?? event?.ts ?? event?.timestamp ?? ""));
    if (Number.isFinite(at)) {
      if (first === null || at < first) first = at;
      if (last === null || at > last) last = at;
    }
  }
  summary.firstAt = first === null ? null : new Date(first).toISOString();
  summary.lastAt = last === null ? null : new Date(last).toISOString();
  return summary;
}

function ensureHistoryIgnored(root) {
  const file = path.join(stateDir(root), ".gitignore");
  const current = readText(file, "");
  if (current.split(/\r?\n/).some((line) => line.trim() === "history.json")) return;
  const next = current && !current.endsWith("\n") ? `${current}\n` : current;
  writeText(file, `${next}history.json\n`);
}

function recordHistory(root, outcomes, now) {
  const file = historyFile(root);
  if (!outcomes.length) return { file, recorded: 0, entries: readHistoryRecord(root).length };
  ensureHistoryIgnored(root);
  const previous = readHistoryRecord(root);
  const entries = outcomes.map((outcome) => ({
    at: new Date(now).toISOString(),
    action: outcome.action,
    run: outcome.run,
    reason: outcome.reason,
    removed: outcome.removed,
    added: outcome.added ?? [],
    bytes: outcome.bytes,
    ...(outcome.finishedAt ? { finishedAt: outcome.finishedAt } : {}),
  }));
  const next = [...entries, ...previous].slice(0, MAX_RECORDS);
  writeJson(file, { version: RECORD_VERSION, entries: next });
  return { file, recorded: entries.length, entries: next.length };
}

/**
 * The protection picture as it is right now. Sizes play no part in protection,
 * so this reads run metadata only; it exists so an action never trusts the
 * snapshot a plan was made from.
 */
function protectionNow(root, id, policy, now) {
  const current = currentId(root);
  const runs = [];
  for (const other of runIds(root)) {
    const run = readRun(root, other, current, now);
    if (run) runs.push(run);
  }
  applyProtection(runs, current, policy);
  return runs.find((run) => run.id === id) ?? null;
}

/**
 * Age, at the moment of the act. A plan only says the run was old enough when
 * the plan was made, and the clock is not part of the store the plan was read
 * from: this measures the run again. No age limit means no removal at all.
 */
function ageSkipReason(run, policy, now) {
  if (policy.maxAgeDays === null) return "age: no age limit is set";
  const ageAt = Date.parse(String(run.ageAt ?? ""));
  if (!Number.isFinite(ageAt)) return "age: the finish time is unknown";
  const age = Math.max(0, now - ageAt);
  if (age <= policy.maxAgeDays * DAY_MS) {
    return `age: finished ${(age / DAY_MS).toFixed(1)} day(s) ago, within the ${policy.maxAgeDays}-day limit`;
  }
  return null;
}

/**
 * Size, at the moment of the act. Compaction is allowed only while the finished
 * history is over the byte budget, and only for the oldest run the policy would
 * pick: a plan made earlier can be wrong about both. The scan is fresh, so the
 * totals describe the store these bytes would be removed from.
 */
function sizeSkipReason(scan, run, root, policy) {
  if (policy.maxBytes === null) return "size: no byte limit is set";
  if (run.compacted) return "size: already compacted";
  if (run.bytes < policy.minCompactBytes) {
    return `size: the run is ${formatBytes(run.bytes)}, under the ${formatBytes(
      policy.minCompactBytes,
    )} compact minimum`;
  }
  if (!fs.existsSync(path.join(runDir(root, run.id), "events.jsonl"))) return "size: event log is gone";
  const total = scan.totals.finishedBytes;
  if (total <= policy.maxBytes) {
    return `size: finished history is ${formatBytes(total)}, within the ${formatBytes(policy.maxBytes)} limit`;
  }
  const [oldest] = scan.runs
    .filter((entry) => !entry.protectedReason && compactable(entry, root, policy))
    .sort((a, b) => String(a.ageAt ?? "").localeCompare(String(b.ageAt ?? "")) || a.id.localeCompare(b.id));
  if (!oldest) return "size: no finished run can be compacted";
  if (oldest.id !== run.id) return `size: ${oldest.id} is older and still compactable`;
  return null;
}

/**
 * Act on one plan entry. The caller holds the state lock, and every rule is
 * rebuilt from disk here, after the plan was made: a run that became current,
 * unfinished, or newly ranked, that is still inside the age limit, or whose
 * bytes the budget no longer needs becomes a skip with the rule named.
 */
function actOnPlan(root, action, policy, now) {
  if (!action || typeof action !== "object") {
    return { status: "skipped", reason: "not a plan action" };
  }
  if (action.action !== "remove" && action.action !== "compact") {
    return { ...action, status: "skipped", reason: `unknown action: ${String(action.action)}` };
  }
  const dir = safeRunDir(root, action.run);
  if (!dir) return { ...action, status: "skipped", reason: "run directory is gone" };
  const run = protectionNow(root, action.run, policy, now);
  if (!run) return { ...action, status: "skipped", reason: "run record is gone" };
  if (run.protectedReason) {
    return { ...action, status: "skipped", reason: `protected: ${run.protectedReason}` };
  }

  if (action.action === "remove") {
    const ageReason = ageSkipReason(run, policy, now);
    if (ageReason) return { ...action, status: "skipped", reason: ageReason };
    const removed = listFiles(dir);
    const bytes = treeStats(dir).bytes;
    fs.rmSync(dir, { recursive: true, force: true });
    return { ...action, status: "applied", removed, bytes };
  }

  const scan = scanHistory(root, { now, policy });
  const live = scan.runs.find((entry) => entry.id === run.id);
  if (!live) return { ...action, status: "skipped", reason: "run record is gone" };
  const sizeReason = sizeSkipReason(scan, live, root, policy);
  if (sizeReason) return { ...action, status: "skipped", reason: sizeReason };

  const eventsFile = path.join(dir, "events.jsonl");
  const summary = summarizeEvents(eventsFile);
  if (!summary) return { ...action, status: "skipped", reason: "event log is gone" };
  const contract = readJson(path.join(dir, "contract.json"), null);
  const result = readJson(path.join(dir, "result.json"), null);
  const compacted = {
    version: HISTORY_VERSION,
    run: action.run,
    compactedAt: new Date(now).toISOString(),
    goal: typeof contract?.goal === "string" ? contract.goal : null,
    verdict: typeof result?.verdict === "string" ? result.verdict : null,
    finishedAt: isoOrNull(result?.finishedAt),
    events: {
      total: summary.total,
      parsed: summary.parsed,
      unparsed: summary.unparsed,
      allow: summary.allow,
      deny: summary.deny,
      unresolved: summary.unresolved,
      firstAt: summary.firstAt,
      lastAt: summary.lastAt,
    },
    removed: [{ path: "events.jsonl", bytes: summary.bytes }],
  };
  writeJson(path.join(dir, "compact.json"), compacted);
  fs.rmSync(eventsFile, { force: true });
  return { ...action, status: "applied", bytes: summary.bytes, summary: compacted.events };
}

/**
 * Apply a plan from `planHistory`. A plan records what the store looked like;
 * it is not permission to act on it. Under the state lock, and against the
 * instant this pass runs at, each entry is measured again before it acts:
 * protection is re-ranked, a remove must still be past the age limit, and a
 * compact must still be needed and still be the oldest run that can give. An
 * entry that fails a check is skipped with the rule named. Without
 * `{ apply: true }` this only reports.
 *
 * `options.now` is the instant the pass runs; it defaults to the wall clock and
 * exists so a test can be deterministic. The plan's own `plannedAt` is never
 * used for a policy check.
 */
export function applyPlan(root, plan, options = {}) {
  if (!plan || !Array.isArray(plan.actions)) {
    throw new TypeError("history: applyPlan needs a plan from planHistory");
  }
  const policy = resolvePolicy(plan.policy);
  if (!Number.isFinite(Date.parse(String(plan.plannedAt ?? "")))) {
    throw new TypeError("history: plan has no plannedAt timestamp");
  }
  const now = options.now === undefined ? Date.now() : resolveNow(options.now);

  if (options.apply !== true) {
    return {
      ...plan,
      policy,
      dryRun: true,
      applied: false,
      outcomes: [],
      record: { file: historyFile(root), recorded: 0, entries: readHistoryRecord(root).length },
    };
  }

  const outcomes = plan.actions.map((action) =>
    withStateLock(root, () => actOnPlan(root, action, policy, now)),
  );
  const applied = outcomes.filter((outcome) => outcome.status === "applied");
  return {
    ...plan,
    policy,
    dryRun: false,
    applied: true,
    outcomes,
    record: recordHistory(root, applied, now),
  };
}

/** Plan and, only with `{ apply: true }`, act. Dry-run is the default. */
export function applyHistory(root, options = {}) {
  return applyPlan(root, planHistory(root, options), options);
}

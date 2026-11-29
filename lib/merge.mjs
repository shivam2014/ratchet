// @ts-check
/**
 * Fast-forward merge provenance.
 *
 * A merge is allowed only when the working tree is clean, the current branch is
 * an ancestor of the branch being merged, and every path the fast-forward
 * brings in passes the rules a write passes. Those rules come from the live
 * contract on disk, never from the caller's copy, and a read-only or deploy
 * contract cannot authorize a merge at all.
 *
 * The merge is performed with `--ff-only`, then provenance is written twice:
 * one row appended to `merges.jsonl` in the run directory, and the latest
 * record in `merge.json` beside it. The history is what keeps every merge; the
 * single record keeps its shape so a reader that knows one record still works.
 * A ledger row also goes into the run's events.jsonl. The ledger row is what
 * `done` reads when it checks that every changed path was observed, so a
 * finished merge is not an invisible edit.
 *
 * `from` is the commit before the merge and `to` is the commit that becomes
 * HEAD. Both are full SHAs, so the record still identifies what happened after
 * the branch moves or is deleted.
 *
 * The review is optional. When supplied it is an inline record, not a review
 * artifact: the review command is a separate unit. A review that requests
 * changes is refused, because recording it next to a completed merge would be
 * contradictory.
 */
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { headCommit } from "./clean.mjs";
import {
  eventsPath,
  isWriterContract,
  liveRuns,
  loadRun,
  runDir,
  runFinished,
} from "./contract.mjs";
import { decide } from "./decide.mjs";
import { appendJsonl, readJson, writeJson } from "./fsx.mjs";
import { matchesAny, matchesAnyCaseInsensitive } from "./glob.mjs";
import { changedPaths } from "./scope-audit.mjs";

/** Where the record lives when a contract has no usable run id. */
export const MERGE_RECORD = ".ratchet/merge.json";

/**
 * Append-only provenance, one JSON object per merge in merge order. The latest
 * record also stays in merge.json, so a reader that knows one record keeps
 * working while every earlier merge is still on disk.
 */
export const MERGE_HISTORY = "merges.jsonl";

/** A run id is a directory name, never a path. */
const RUN_ID = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;

export const REVIEW_VERDICTS = Object.freeze(["approved", "changes-requested"]);
const REVIEW_FIELDS = Object.freeze(["by", "verdict", "at", "note", "ref"]);

function git(root, args) {
  return spawnSync("git", args, { cwd: root, encoding: "utf8" });
}

function nonEmpty(value) {
  return typeof value === "string" && value.trim() !== "";
}

/** The checked-out branch name, or null on a detached HEAD. */
export function currentBranch(root) {
  const result = git(root, ["symbolic-ref", "--quiet", "--short", "HEAD"]);
  if (result.status !== 0) return null;
  return String(result.stdout || "").trim() || null;
}

/**
 * Resolve a local or remote branch to its commit. A tag or raw SHA is refused:
 * the record names a branch, so the input has to be one.
 */
export function resolveBranch(root, branch) {
  const value = String(branch ?? "").trim();
  if (!value || value.startsWith("-")) return null;
  for (const ref of [`refs/heads/${value}`, `refs/remotes/${value}`]) {
    const result = git(root, ["rev-parse", "--verify", "--quiet", `${ref}^{commit}`]);
    if (result.status === 0) {
      const sha = String(result.stdout || "").trim();
      if (sha) return sha;
    }
  }
  return null;
}

/**
 * True when `ancestor` is an ancestor of `descendant`, which is the condition
 * for a fast-forward from ancestor to descendant. Null when git cannot answer.
 */
export function isAncestor(root, ancestor, descendant) {
  const result = git(root, ["merge-base", "--is-ancestor", ancestor, descendant]);
  if (result.status === 0) return true;
  if (result.status === 1) return false;
  return null;
}

/**
 * Paths that differ between two commits, sorted and repo-relative. Rename
 * detection is off, so a rename contributes both the old and the new path:
 * checking only the new name would let a delete of an out-of-scope file pass.
 */
export function incomingPaths(root, from, to) {
  const result = git(root, ["diff", "--name-only", "-z", "--no-renames", from, to]);
  if (result.status !== 0) return null;
  return [...new Set(String(result.stdout || "").split("\0").filter(Boolean))].sort();
}

/** Paths outside the contract scope. An empty scope allows nothing. */
export function outsideScope(paths, contract) {
  const scope = Array.isArray(contract?.scope) ? contract.scope : [];
  return paths.filter((p) => !matchesAny(p, scope));
}

/**
 * Incoming paths under `.ratchet` are guard state, not task state. A merge that
 * brings a new config, kill switch, run contract, or event log would rewrite
 * the rules that authorize it. Gate artifacts are the one exception: a skill
 * gate owns its plan/sketch file and a task may write it.
 */
export function guardStatePaths(paths, contract = null) {
  const allowed = new Set(
    (Array.isArray(contract?.gates) ? contract.gates : [])
      .map((gate) => gate?.artifact)
      .filter((artifact) => typeof artifact === "string" && artifact)
      .map((artifact) => artifact.replaceAll("\\", "/").toLowerCase()),
  );
  return paths.filter((p) => {
    const value = String(p).replaceAll("\\", "/").toLowerCase();
    const guarded = value === ".ratchet" || value.startsWith(".ratchet/");
    return guarded && !allowed.has(value);
  });
}

/** Incoming paths denied by the live contract's deny list. */
export function deniedPaths(paths, contract) {
  const deny = Array.isArray(contract?.deny) ? contract.deny : [];
  return paths.filter((p) => matchesAnyCaseInsensitive(p, deny));
}

/**
 * Resolve the live contract for a merge. The caller may pass a copy, but only
 * its id is trusted: every rule comes from the stored contract, and the run
 * must still be open and owned by this checkout.
 */
function resolveLiveContract(root, provided) {
  const id = typeof provided?.id === "string" ? provided.id.trim() : "";
  if (!id) return { error: "a live contract is required to check the incoming paths", contract: null };
  if (!RUN_ID.test(id)) return { error: `contract id "${id}" is not a run id`, contract: null };
  const contract = loadRun(root, id);
  if (!contract) return { error: `contract ${id} is not a readable run in .ratchet/runs`, contract: null };
  if (runFinished(root, id)) return { error: `contract ${id} is finished; start a new contract`, contract: null };
  if (!liveRuns(root).some((run) => run.id === id)) {
    return { error: `contract ${id} is not live in this checkout`, contract: null };
  }
  return { error: null, contract };
}

/** The session a contract answers to, for the guard's own lookup. */
function contractSessionId(contract) {
  const lead = contract?.session_id;
  if (lead !== undefined && lead !== null && String(lead).trim()) return String(lead).trim();
  for (const alias of Array.isArray(contract?.aliases) ? contract.aliases : []) {
    if (alias !== undefined && alias !== null && String(alias).trim()) return String(alias).trim();
  }
  return undefined;
}

/**
 * Ask the central guard to decide a synthetic write of every incoming path.
 * This is how the merge inherits the rules a write already faces: skill gates,
 * file budgets, and anything the guard learns later. The core path rules run
 * first, so a denial here is not a second copy of the same refusal.
 */
function writeRefusal(root, contract, paths) {
  const decision = decide(root, {
    version: 1,
    type: "tool.before",
    harness: "ratchet",
    session_id: contractSessionId(contract),
    tool: "write",
    input: { files: paths },
    cwd: root,
  });
  if (decision.allow) {
    if (decision.runId === contract.id) return null;
    return `the guard resolved contract ${decision.runId ?? "(none)"} instead of ${contract.id}`;
  }
  return String(decision.reason || `the guard refused a write of ${paths.length} incoming path(s)`);
}

/**
 * Validate and normalise a review record:
 *
 *   { by: "name", verdict: "approved" | "changes-requested",
 *     at?: ISO date, note?: string, ref?: string }
 *
 * `at`, `note` and `ref` are optional. The returned value always carries all
 * five keys so the stored record has one shape. Unknown keys are refused so a
 * misspelled field is not silently dropped from provenance.
 */
export function validateReview(review) {
  if (review === undefined || review === null) return { ok: true, errors: [], value: null };
  if (typeof review !== "object" || Array.isArray(review)) {
    return { ok: false, errors: ["review must be an object"], value: null };
  }
  const errors = [];
  for (const key of Object.keys(review)) {
    if (!REVIEW_FIELDS.includes(key)) errors.push(`review.${key} is not a known field`);
  }
  if (!nonEmpty(review.by)) errors.push("review.by must be a non-empty string");
  if (!REVIEW_VERDICTS.includes(review.verdict)) {
    errors.push(`review.verdict must be one of: ${REVIEW_VERDICTS.join(", ")}`);
  }
  let at = null;
  if (review.at !== undefined && review.at !== null) {
    const stamp = typeof review.at === "string" ? Date.parse(review.at) : NaN;
    if (Number.isNaN(stamp)) errors.push("review.at must be an ISO date");
    else at = new Date(stamp).toISOString();
  }
  for (const key of ["note", "ref"]) {
    const value = review[key];
    if (value !== undefined && value !== null && !nonEmpty(value)) {
      errors.push(`review.${key} must be a non-empty string when present`);
    }
  }
  if (errors.length) return { ok: false, errors, value: null };
  return {
    ok: true,
    errors: [],
    value: {
      by: review.by.trim(),
      verdict: review.verdict,
      at,
      note: nonEmpty(review.note) ? review.note.trim() : null,
      ref: nonEmpty(review.ref) ? review.ref.trim() : null,
    },
  };
}

/**
 * The record path for a contract: beside contract.json and result.json so the
 * provenance belongs to the run, not to the checkout. A contract without a
 * safe run id falls back to the state directory.
 */
export function mergeRecordPath(root, contract) {
  const id = typeof contract?.id === "string" ? contract.id.trim() : "";
  if (RUN_ID.test(id)) {
    return path.join(runDir(root, id), "merge.json");
  }
  return path.join(root, MERGE_RECORD);
}

/** The append-only history, in the same run directory as the latest record. */
export function mergeHistoryPath(root, contract) {
  return path.join(path.dirname(mergeRecordPath(root, contract)), MERGE_HISTORY);
}

/**
 * A contract written before the history existed has only its latest record.
 * Copy that record in once, so the first new merge does not hide it.
 */
function seedMergeHistory(historyFile, recordFile) {
  if (fs.existsSync(historyFile)) return;
  const previous = readJson(recordFile, null);
  if (!previous || typeof previous !== "object" || Array.isArray(previous)) return;
  appendJsonl(historyFile, previous);
}

/**
 * Inspect a fast-forward merge without changing the checkout. All checks run
 * so the caller sees every reason at once. `ok` is true only when nothing would
 * be refused; an already-up-to-date branch is `ok` with `upToDate: true`.
 *
 * options: { branch, contract, review }
 */
export function inspectMerge(root, options = {}) {
  const branch = typeof options.branch === "string" ? options.branch.trim() : "";
  const onto = currentBranch(root);
  const from = headCommit(root);
  const errors = [];
  /** @type {any} */
  const result = {
    ok: false,
    branch,
    onto,
    from,
    to: null,
    contract: null,
    sessionId: null,
    readOnly: false,
    writable: false,
    paths: [],
    outside: [],
    guard: [],
    denied: [],
    dirty: [],
    clean: false,
    upToDate: false,
    review: null,
    errors,
  };

  if (!from) {
    errors.push("not a git repository (or no commits)");
    return result;
  }
  if (!onto) {
    errors.push("HEAD is detached; check out the branch to fast-forward");
    return result;
  }
  if (!branch) {
    errors.push("a branch to merge is required");
    return result;
  }
  if (branch === onto) {
    errors.push(`"${branch}" is the current branch`);
    return result;
  }
  const to = resolveBranch(root, branch);
  if (!to) {
    errors.push(`branch "${branch}" was not found`);
    return result;
  }
  result.to = to;

  const dirty = changedPaths(root);
  if (dirty === null) {
    errors.push("cannot read the working tree");
  } else if (dirty.length) {
    result.dirty = [...dirty].sort();
    errors.push(`working tree is not clean (${dirty.length} changed path(s))`);
  } else {
    result.clean = true;
  }

  const ancestor = isAncestor(root, from, to);
  if (ancestor === null) {
    errors.push(`cannot compare ${from} and ${to}`);
  } else if (!ancestor) {
    errors.push(`branch "${branch}" cannot fast-forward: ${from} is not an ancestor of ${to}`);
  } else {
    result.upToDate = from === to;
  }

  const paths = incomingPaths(root, from, to);
  if (paths === null) {
    errors.push(`cannot list paths between ${from} and ${to}`);
  } else {
    result.paths = paths;
  }

  const resolved = resolveLiveContract(root, options.contract);
  if (resolved.error) {
    errors.push(resolved.error);
  } else {
    const contract = resolved.contract;
    result.contract = contract.id;
    result.sessionId = contractSessionId(contract) ?? null;
    result.readOnly = Boolean(contract.readOnly);
    result.writable = isWriterContract(contract);
    if (contract.readOnly) {
      errors.push(`contract ${contract.id} is read-only; a merge needs a writable contract`);
    } else if (!result.writable) {
      errors.push(`contract ${contract.id} is a deploy contract; a merge needs a writer contract`);
    }

    const scope = Array.isArray(contract.scope) ? contract.scope : null;
    if (!scope) {
      errors.push("contract scope must be an array of globs");
    } else {
      result.outside = outsideScope(result.paths, contract);
      if (!scope.length) errors.push("contract has no write scope");
      else if (result.outside.length) {
        errors.push(`${result.outside.length} incoming path(s) are outside the contract scope`);
      }
    }

    result.guard = guardStatePaths(result.paths, contract);
    if (result.guard.length) {
      errors.push(`${result.guard.length} incoming path(s) are guard state: ${result.guard.join(", ")}`);
    }

    result.denied = deniedPaths(result.paths, contract);
    if (result.denied.length) {
      errors.push(`${result.denied.length} incoming path(s) are denied by the contract: ${result.denied.join(", ")}`);
    }

    const budgets = contract.budgets;
    const budgeted =
      Number.isFinite(Number(budgets?.maxFiles)) && Number.isFinite(Number(budgets?.maxWrites));
    if (!budgeted) {
      errors.push("contract budgets must carry numeric maxFiles and maxWrites");
    } else if (
      result.writable &&
      result.paths.length &&
      scope &&
      scope.length &&
      !result.outside.length &&
      !result.guard.length &&
      !result.denied.length
    ) {
      // The guard's decision covers the rules not duplicated here: skill gates
      // and the file/write budgets, using the same event shape a write uses.
      const refusal = writeRefusal(root, contract, result.paths);
      if (refusal) errors.push(refusal);
    }
  }

  const review = validateReview(options.review);
  if (!review.ok) {
    errors.push(...review.errors);
  } else if (review.value) {
    result.review = review.value;
    if (review.value.verdict === "changes-requested") {
      errors.push('review verdict "changes-requested" does not allow a merge');
    }
  }

  result.ok = errors.length === 0;
  return result;
}

/**
 * Perform the inspected fast-forward and write the provenance records.
 *
 * Failure atomicity: every refusal happens before git changes anything, so a
 * refused merge leaves HEAD, the index and the tree untouched and writes no
 * record. A successful merge is then verified against `to` before the records
 * are written. If a record write itself fails, the merge is not rolled back;
 * the result says `merged: true` with the missing record named, so the caller
 * can fail loudly instead of reporting provenance that does not exist.
 *
 * options: { branch, contract, review, recordPath }
 */
export function fastForwardMerge(root, options = {}) {
  const plan = inspectMerge(root, options);
  const refused = { ...plan, merged: false, head: null, record: null, recordPath: null, ledger: null };
  if (!plan.ok) return refused;
  if (plan.upToDate) return { ...refused, head: plan.to };
  if (!plan.contract) {
    return { ...refused, ok: false, errors: [...plan.errors, "a live contract is required to record the merge"] };
  }

  // Merge the inspected SHA, not the branch name: the branch may move between
  // inspection and the merge, and the record must describe what was checked.
  const merge = git(root, ["merge", "--ff-only", plan.to]);
  if (merge.status !== 0) {
    const detail =
      String(merge.stderr || merge.stdout || "")
        .split("\n")
        .map((line) => line.trim())
        .filter(Boolean)[0] ?? "git merge --ff-only failed";
    return { ...refused, ok: false, errors: [detail] };
  }

  const head = headCommit(root);
  if (head !== plan.to) {
    return {
      ...plan,
      ok: false,
      merged: true,
      head,
      record: null,
      recordPath: null,
      ledger: null,
      errors: [`fast-forward ended at ${head ?? "no commit"} instead of ${plan.to}`],
    };
  }

  const contractId = plan.contract;
  const mergedAt = new Date().toISOString();
  const record = {
    version: 1,
    branch: plan.branch,
    onto: plan.onto,
    from: plan.from,
    to: plan.to,
    paths: plan.paths,
    review: plan.review,
    contract: contractId,
    mergedAt,
  };
  const file = options.recordPath
    ? path.resolve(root, options.recordPath)
    : mergeRecordPath(root, { id: contractId });
  const history = mergeHistoryPath(root, { id: contractId });

  // `done` audits events.jsonl, not merge.json. A merge row with op "write"
  // makes every incoming path observed, so a clean fast-forward is not an
  // invisible edit that forces --allow-unobserved.
  const ledger = {
    ts: mergedAt,
    harness: "ratchet",
    session_id: plan.sessionId,
    agent: null,
    tool: "merge",
    op: "write",
    paths: plan.paths,
    decision: "allow",
    reason: `fast-forward ${plan.branch} into ${plan.onto}`,
    unresolved: false,
    disabled: false,
    command: `git merge --ff-only ${plan.to}`,
    merge: { branch: plan.branch, from: plan.from, to: plan.to },
  };

  // Append to the history first: if the latest-record write fails afterwards,
  // the merge is still in the one file that never replaces an earlier merge.
  let historyError = null;
  try {
    seedMergeHistory(history, file);
    appendJsonl(history, record);
  } catch (err) {
    historyError = err;
  }
  let recordError = null;
  try {
    writeJson(file, record);
  } catch (err) {
    recordError = err;
  }
  let ledgerError = null;
  try {
    appendJsonl(eventsPath(root, contractId), ledger);
  } catch (err) {
    ledgerError = err;
  }

  if (historyError || recordError || ledgerError) {
    const problems = [];
    if (historyError) problems.push(`merged, but the merge history was not written: ${historyError.message}`);
    if (recordError) problems.push(`merged, but the provenance record was not written: ${recordError.message}`);
    if (ledgerError) problems.push(`merged, but the ledger row was not written: ${ledgerError.message}`);
    return {
      ...plan,
      ok: false,
      merged: true,
      head,
      record: recordError ? null : record,
      recordPath: file,
      ledger: ledgerError ? null : ledger,
      errors: problems,
    };
  }

  return {
    ...plan,
    ok: true,
    merged: true,
    head,
    record,
    recordPath: file,
    ledger,
  };
}

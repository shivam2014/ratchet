// @ts-check
/**
 * Fast-forward merge provenance.
 *
 * A merge is allowed only when the working tree is clean, the current branch is
 * an ancestor of the branch being merged, and every path the fast-forward
 * brings in is inside the live contract scope. The merge is performed with
 * `--ff-only`, then a record is written next to the run's other artifacts.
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
import path from "node:path";
import { headCommit } from "./clean.mjs";
import { runDir } from "./contract.mjs";
import { writeJson } from "./fsx.mjs";
import { matchesAny } from "./glob.mjs";
import { changedPaths } from "./scope-audit.mjs";

/** Where the record lives when a contract has no usable run id. */
export const MERGE_RECORD = ".ratchet/merge.json";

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
  if (/^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(id)) {
    return path.join(runDir(root, id), "merge.json");
  }
  return path.join(root, MERGE_RECORD);
}

/**
 * Inspect a fast-forward merge without changing the checkout. All checks run
 * so the caller sees every reason at once. `ok` is true only when nothing would
 * be refused; an already-up-to-date branch is `ok` with `upToDate: true`.
 *
 * options: { branch, contract, review }
 */
export function inspectMerge(root, options = {}) {
  const contract = options.contract ?? null;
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
    paths: [],
    outside: [],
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

  if (!contract || typeof contract !== "object") {
    errors.push("a contract is required to check the incoming paths");
  } else if (!Array.isArray(contract.scope)) {
    errors.push("contract scope must be an array of globs");
  } else {
    result.outside = outsideScope(result.paths, contract);
    if (result.outside.length) {
      errors.push(`${result.outside.length} incoming path(s) are outside the contract scope`);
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
 * Perform the inspected fast-forward and write the provenance record.
 *
 * Failure atomicity: every refusal happens before git changes anything, so a
 * refused merge leaves HEAD, the index and the tree untouched and writes no
 * record. A successful merge is then verified against `to` before the record
 * is written. If the record write itself fails, the merge is not rolled back;
 * the result says `merged: true` with `record: null` and the error, so the
 * caller can fail loudly instead of reporting provenance that does not exist.
 *
 * options: { branch, contract, review, recordPath }
 */
export function fastForwardMerge(root, options = {}) {
  const plan = inspectMerge(root, options);
  if (!plan.ok) return { ...plan, merged: false, head: null, record: null, recordPath: null };
  if (plan.upToDate) {
    return { ...plan, merged: false, head: plan.to, record: null, recordPath: null };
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
    return { ...plan, ok: false, merged: false, head: null, record: null, recordPath: null, errors: [detail] };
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
      errors: [`fast-forward ended at ${head ?? "no commit"} instead of ${plan.to}`],
    };
  }

  const contract = options.contract ?? null;
  const record = {
    version: 1,
    branch: plan.branch,
    onto: plan.onto,
    from: plan.from,
    to: plan.to,
    paths: plan.paths,
    review: plan.review,
    contract: typeof contract?.id === "string" ? contract.id : null,
    mergedAt: new Date().toISOString(),
  };
  const file = options.recordPath
    ? path.resolve(root, options.recordPath)
    : mergeRecordPath(root, contract);
  try {
    writeJson(file, record);
  } catch (err) {
    return {
      ...plan,
      ok: false,
      merged: true,
      head,
      record: null,
      recordPath: file,
      errors: [`merged, but the provenance record was not written: ${err.message}`],
    };
  }
  return { ...plan, ok: true, merged: true, head, record, recordPath: file };
}

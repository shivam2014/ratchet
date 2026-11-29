// @ts-check
import fs from "node:fs";
import path from "node:path";
import { contractSessions, runDir } from "./contract.mjs";
import { headCommit, trackedChanges } from "./clean.mjs";
import { readJson, writeJson } from "./fsx.mjs";

/**
 * The independent review artifact.
 *
 * A review is only evidence when the reviewer could not have written the work.
 * The module therefore checks the run's shape before it records a verdict:
 * the reviewer contract is read-only, it names at least one session, none of
 * those sessions belongs to the work run, the tree is clean, and the reviewer
 * started at the same commit that is being reviewed.
 *
 * This is a record, not a signature. A caller can still edit the file by hand;
 * that is why the record is versioned and why re-recording is refused by
 * default.
 */
export const REVIEW_FILE = "review.json";
export const REVIEW_VERSION = 1;
export const REVIEW_VERDICTS = Object.freeze(["pass", "fail"]);

function shortHead(value) {
  const text = String(value ?? "").trim();
  return text ? text.slice(0, 12) : "none";
}

function resultOf(root, id) {
  if (!id) return null;
  return readJson(path.join(runDir(root, String(id)), "result.json"), null);
}

/** The commit a finished run recorded, or null when it never closed. */
function resultHead(result) {
  const value = result?.git?.head;
  return typeof value === "string" && value.trim() ? value.trim() : null;
}

function sessionList(contract) {
  return contractSessions(contract);
}

function sessionProblems(work, reviewer, problems) {
  const workSessions = sessionList(work);
  const reviewerSessions = sessionList(reviewer);
  if (!reviewerSessions.length) {
    problems.push(`reviewer run ${reviewer.id} has no session; an independent review needs its own session`);
  }
  if (!workSessions.length) {
    problems.push(`work run ${work.id} has no session; independence cannot be established`);
  }
  const shared = reviewerSessions.filter((session) => workSessions.includes(session));
  if (shared.length) {
    problems.push(
      `reviewer session ${shared.join(", ")} is also bound to work run ${work.id}; the reviewer must be a different session`,
    );
  }
}

function expectedHead(root, work, requested) {
  const recorded = resultHead(resultOf(root, work.id));
  const current = headCommit(root);
  const pinned = requested === undefined || requested === null ? "" : String(requested).trim();
  return { recorded, current, expected: pinned || recorded || current || null, pinned };
}

/** The canonical location of a reviewer run's artifact. */
export function reviewPath(root, reviewerRunId) {
  return path.join(runDir(root, String(reviewerRunId ?? "")), REVIEW_FILE);
}

/**
 * Validate the reviewer run itself, without a verdict. The checks run in the
 * order the trust depends on them: read-only, independent session, clean tree,
 * matching head. All problems are returned so the caller can show the whole
 * refusal in one turn.
 *
 * `head` pins the reviewed commit explicitly. When omitted, the work run's
 * recorded head wins, then the current HEAD. A work run that never finished
 * can therefore still be reviewed against the checkout it left behind.
 *
 * @param {string} root
 * @param {{ work?: any, reviewer?: any, head?: string }} [options]
 */
export function validateReview(root, options = {}) {
  const work = options?.work;
  const reviewer = options?.reviewer;
  const problems = [];

  if (!work || typeof work !== "object") problems.push("work run is required");
  if (!reviewer || typeof reviewer !== "object") problems.push("reviewer run is required");
  if (problems.length) return { ok: false, problems, head: null };

  if (!work.id) problems.push("work run has no id");
  if (!reviewer.id) problems.push("reviewer run has no id");
  if (work.id && reviewer.id && String(work.id) === String(reviewer.id)) {
    problems.push(`reviewer run ${reviewer.id} is the work run; an independent review needs its own contract`);
  }
  if (reviewer.readOnly !== true) {
    problems.push(`reviewer run ${reviewer.id} is not a read-only contract`);
  }
  sessionProblems(work, reviewer, problems);

  // Only tracked changes matter: a review is of a commit, and a reviewer's
  // untracked scratch notes are not part of it.
  const changed = trackedChanges(root);
  if (changed === null) {
    problems.push("cannot verify a clean tree: not a git repository");
  } else if (changed.length) {
    const sample = changed.slice(0, 5).join(", ");
    const more = changed.length > 5 ? `, +${changed.length - 5} more` : "";
    problems.push(`working tree is not clean: ${changed.length} tracked path(s) modified (${sample}${more})`);
  }

  const heads = expectedHead(root, work, options?.head);
  if (heads.pinned && heads.recorded && heads.pinned !== heads.recorded) {
    problems.push(
      `requested head ${shortHead(heads.pinned)} does not match work run ${work.id} head ${shortHead(heads.recorded)}`,
    );
  }
  if (!heads.expected) {
    problems.push("cannot resolve the head under review");
  } else {
    const base = typeof reviewer.baseCommit === "string" ? reviewer.baseCommit.trim() : "";
    if (!base) {
      problems.push(`reviewer run ${reviewer.id} has no base commit`);
    } else if (base !== heads.expected) {
      problems.push(
        `reviewer started at ${shortHead(base)}, but the head under review is ${shortHead(heads.expected)}`,
      );
    }
    if (!heads.current) {
      problems.push("cannot verify HEAD: not a git repository");
    } else if (heads.current !== heads.expected) {
      problems.push(`HEAD is ${shortHead(heads.current)}, but the head under review is ${shortHead(heads.expected)}`);
    }
  }

  return { ok: problems.length === 0, problems, head: heads.expected };
}

function approachHashOf(value, problems) {
  if (value === undefined || value === null) return null;
  if (typeof value !== "string") {
    problems.push("approachHash must be a string when provided");
    return null;
  }
  const text = value.trim();
  return text || null;
}

/**
 * Validate the run and build the record. A reviewer's "fail" verdict is a
 * valid record: the artifact carries the decision, it does not require the
 * decision to be "pass". A missing or unknown verdict, or a blank reason, is
 * refused because it cannot support a later decision.
 *
 * `approachHash` is optional and passed through. It is deliberately not
 * recomputed or trusted: this is not cryptographic attestation.
 *
 * @param {string} root
 * @param {{ work?: any, reviewer?: any, verdict?: string, reason?: string, approachHash?: string, head?: string }} [options]
 */
export function buildReview(root, options = {}) {
  const verdict = typeof options?.verdict === "string" ? options.verdict.trim().toLowerCase() : "";
  const reason = typeof options?.reason === "string" ? options.reason.trim() : "";
  const problems = [];
  if (!REVIEW_VERDICTS.includes(verdict)) {
    problems.push(`verdict must be one of: ${REVIEW_VERDICTS.join(", ")}`);
  }
  if (!reason) problems.push("reason must be a non-empty string");
  const approachHash = approachHashOf(options?.approachHash, problems);

  const validation = validateReview(root, options);
  if (!validation.ok || problems.length) {
    return { ok: false, problems: [...validation.problems, ...problems], record: null };
  }

  const work = options.work;
  const reviewer = options.reviewer;
  const reviewerSessions = sessionList(reviewer);
  const workSessions = sessionList(work);
  return {
    ok: true,
    problems: [],
    record: {
      version: REVIEW_VERSION,
      reviewer: {
        run: reviewer.id,
        role: reviewer.role ?? null,
        session: reviewerSessions[0] ?? null,
        sessions: reviewerSessions,
      },
      work: {
        run: work.id,
        role: work.role ?? null,
        session: workSessions[0] ?? null,
        sessions: workSessions,
      },
      verdict,
      reason,
      head: validation.head,
      approachHash,
      createdAt: new Date().toISOString(),
    },
  };
}

/**
 * Build and write the artifact into the reviewer run directory. Re-recording
 * is refused so a verdict cannot be replaced silently; a genuine second look
 * needs a new reviewer run, or an explicit `overwrite: true` from the caller.
 *
 * @param {string} root
 * @param {object} [options]
 */
export function recordReview(root, options = {}) {
  const built = buildReview(root, options);
  if (!built.ok) return built;
  const file = reviewPath(root, built.record.reviewer.run);
  if (fs.existsSync(file) && options?.overwrite !== true) {
    return {
      ok: false,
      problems: [`a review is already recorded at ${file}; start a new reviewer run or pass overwrite: true`],
      record: null,
      path: file,
    };
  }
  writeJson(file, built.record);
  return { ...built, path: file };
}

/** Read a recorded review. Null when absent or written by another version. */
export function loadReview(root, reviewerRunId) {
  if (!reviewerRunId) return null;
  const record = readJson(reviewPath(root, reviewerRunId), null);
  if (!record || record.version !== REVIEW_VERSION) return null;
  return record;
}

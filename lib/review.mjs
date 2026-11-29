// @ts-check
import fs from "node:fs";
import path from "node:path";
import { contractSessions, loadRun, runDir, runsDir } from "./contract.mjs";
import { headCommit, trackedChanges } from "./clean.mjs";
import { readJson, writeJson } from "./fsx.mjs";

/**
 * The independent review artifact.
 *
 * A review is only evidence when the reviewer could not have written the work.
 * The module therefore resolves both runs on disk before it records a verdict:
 * the caller's object is a handle, not evidence, and only its id is read. The
 * facts that matter (read-only, session, base commit, role) are re-read from
 * the run directory every time.
 *
 * A run id must be one plain directory name inside `.ratchet/runs`. A traversing
 * id or a symlinked run directory is refused before any read or write, so the
 * artifact cannot land outside the runs directory.
 *
 * The artifact itself must be a plain file. Its path is checked with `lstat`
 * before a write, so a link or any other non-regular entry is refused rather
 * than replaced or followed. The check lives in this module because the
 * artifact is evidence: it cannot depend on a hook having blocked the link.
 *
 * This is a record, not a signature. A caller can still edit the file by hand;
 * that is why the record is versioned and why re-recording is refused by
 * default.
 */
export const REVIEW_FILE = "review.json";
export const REVIEW_VERSION = 1;
export const REVIEW_VERDICTS = Object.freeze(["pass", "fail"]);

/**
 * A run id is generated as `<timestamp>-<slug>`, optionally suffixed. Only
 * characters that can appear in a single directory name are accepted, so a
 * separator, a drive prefix, or a `..` can never reach the filesystem.
 */
const RUN_ID = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;

/** True when a value can name a run directory directly under `.ratchet/runs`. */
export function isRunId(value) {
  return typeof value === "string" && RUN_ID.test(value);
}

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

/** The id a handle names. An object is only a wrapper; its other fields are ignored. */
function runIdOf(value) {
  const raw = value && typeof value === "object" ? value.id : value;
  if (raw === undefined || raw === null) return "";
  return String(raw).trim();
}

function realOrResolved(dir) {
  try {
    return fs.realpathSync(dir);
  } catch {
    return path.resolve(dir);
  }
}

/** True when `dir` really lives under the runs directory, links resolved. */
function insideRuns(root, dir) {
  const base = realOrResolved(runsDir(root));
  const target = realOrResolved(dir);
  const rel = path.relative(base, target);
  return rel !== "" && !rel.startsWith("..") && !path.isAbsolute(rel);
}

const MISSING_RUN = "a review is evidence only when both runs exist in .ratchet/runs";

/**
 * Resolve a caller's handle to the contract on disk. Every reason for refusal
 * is pushed onto `problems`; the returned contract carries the facts the
 * artifact is built from, never the caller's version of them.
 *
 * @param {string} root
 * @param {any} value A run object (only `id` is read) or a run id.
 * @param {string} label "work" or "reviewer", for the refusal text.
 * @param {string[]} problems
 */
function locateRun(root, value, label, problems) {
  if (value === undefined || value === null) {
    problems.push(`${label} run is required`);
    return null;
  }
  const id = runIdOf(value);
  if (!id) {
    problems.push(`${label} run has no id`);
    return null;
  }
  if (!isRunId(id)) {
    problems.push(
      `${label} run id ${JSON.stringify(id)} is not a single path segment; a run id must stay inside .ratchet/runs`,
    );
    return null;
  }

  const dir = runDir(root, id);
  let stat;
  try {
    stat = fs.lstatSync(dir);
  } catch {
    problems.push(`no ${label} run ${id} on disk; ${MISSING_RUN}`);
    return null;
  }
  if (stat.isSymbolicLink()) {
    problems.push(`${label} run ${id} is a symlink; .ratchet/runs entries must be real directories`);
    return null;
  }
  if (!stat.isDirectory()) {
    problems.push(`${label} run ${id} is not a directory`);
    return null;
  }
  if (!insideRuns(root, dir)) {
    problems.push(`${label} run ${id} resolves outside .ratchet/runs`);
    return null;
  }

  const contract = loadRun(root, id);
  if (!contract) {
    problems.push(`no ${label} run ${id} on disk; ${MISSING_RUN}`);
    return null;
  }
  if (String(contract.id) !== id) {
    problems.push(`run directory ${id} declares contract id ${contract.id}; the directory name is the run id`);
    return null;
  }
  return contract;
}

/** The canonical location of a reviewer run's artifact, or null for an unsafe id. */
export function reviewPath(root, reviewerRunId) {
  if (!isRunId(reviewerRunId)) return null;
  return path.join(runDir(root, reviewerRunId), REVIEW_FILE);
}

const LINK_ARTIFACT = "a review artifact must be a regular file, not a link";

/**
 * Why the artifact path cannot hold a record, or null when it is absent or a
 * plain file. `lstat` is deliberate: a symlinked `review.json` is refused even
 * when its target does not exist, so the caller gets a clear refusal instead of
 * a silently replaced link. An unreadable path is refused too, because the
 * writer cannot prove what it would replace.
 */
function artifactProblem(file) {
  let stat;
  try {
    stat = fs.lstatSync(file);
  } catch (error) {
    if (error?.code === "ENOENT") return null;
    return `cannot inspect the review artifact path ${file}: ${error?.message ?? error}`;
  }
  if (stat.isSymbolicLink()) {
    return `review artifact ${file} is a symlink; ${LINK_ARTIFACT}`;
  }
  if (!stat.isFile()) {
    return `review artifact path ${file} is not a regular file; refusing to write there`;
  }
  return null;
}

/**
 * Validate the two runs on disk, without a verdict. The checks run in the order
 * the trust depends on them: both runs exist, the reviewer is not the work run,
 * its contract is read-only, its session is independent, the tree is clean, and
 * it started at the head under review. All problems are returned so the caller
 * can show the whole refusal in one turn.
 *
 * `work` and `reviewer` may be run objects (the CLI already holds them) or bare
 * run ids. Only the id is taken from an object.
 *
 * `head` pins the reviewed commit explicitly. When omitted, the work run's
 * recorded head wins, then the current HEAD. A work run that never finished
 * can therefore still be reviewed against the checkout it left behind.
 *
 * @param {string} root
 * @param {{ work?: any, reviewer?: any, head?: string }} [options]
 */
export function validateReview(root, options = {}) {
  const problems = [];
  const work = locateRun(root, options?.work, "work", problems);
  const reviewer = locateRun(root, options?.reviewer, "reviewer", problems);
  if (!work || !reviewer) return { ok: false, problems, head: null, work, reviewer };

  if (String(work.id) === String(reviewer.id)) {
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

  return { ok: problems.length === 0, problems, head: heads.expected, work, reviewer };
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
 * Validate the runs and build the record from their contracts on disk. A
 * reviewer's "fail" verdict is a valid record: the artifact carries the
 * decision, it does not require the decision to be "pass". A missing or
 * unknown verdict, or a blank reason, is refused because it cannot support a
 * later decision.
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

  const work = validation.work;
  const reviewer = validation.reviewer;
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
 * The reviewer run is located again immediately before the write, so a
 * directory that became a link after validation is refused rather than
 * followed. The artifact path is checked the same way: a link or a
 * non-regular file there is refused, whatever `overwrite` says.
 *
 * @param {string} root
 * @param {object} [options]
 */
export function recordReview(root, options = {}) {
  const built = buildReview(root, options);
  if (!built.ok) return built;

  const problems = [];
  const reviewer = locateRun(root, built.record.reviewer.run, "reviewer", problems);
  if (!reviewer) return { ok: false, problems, record: null };
  const file = reviewPath(root, reviewer.id);
  if (!file) {
    return { ok: false, problems: [`reviewer run ${reviewer.id} has no safe artifact path`], record: null };
  }

  const artifact = artifactProblem(file);
  if (artifact) return { ok: false, problems: [artifact], record: null, path: file };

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

/**
 * Read a recorded review. Null when absent, written by another version, named
 * by an unsafe id, parked behind a run directory that is not a real directory,
 * or stored anywhere but a plain file: a linked artifact is not evidence.
 */
export function loadReview(root, reviewerRunId) {
  const id = runIdOf(reviewerRunId);
  if (!isRunId(id)) return null;
  const dir = runDir(root, id);
  let stat;
  try {
    stat = fs.lstatSync(dir);
  } catch {
    return null;
  }
  if (stat.isSymbolicLink() || !stat.isDirectory()) return null;
  const file = reviewPath(root, id);
  if (!file) return null;
  if (artifactProblem(file)) return null;
  const record = readJson(file, null);
  if (!record || record.version !== REVIEW_VERSION) return null;
  return record;
}

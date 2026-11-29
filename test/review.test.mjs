import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";

import { createContract, runDir, saveContract } from "../lib/contract.mjs";
import { writeJson } from "../lib/fsx.mjs";
import {
  REVIEW_VERDICTS,
  buildReview,
  loadReview,
  recordReview,
  reviewPath,
  validateReview,
} from "../lib/review.mjs";

function git(dir, ...args) {
  const result = spawnSync(
    "git",
    ["-c", "user.email=test@example.com", "-c", "user.name=test", "-c", "commit.gpgsign=false", ...args],
    { cwd: dir, encoding: "utf8" },
  );
  assert.equal(result.status, 0, result.stderr);
  return String(result.stdout || "").trim();
}

function tempRepo(t, prefix = "ratchet-review-") {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  git(dir, "init", "-q");
  fs.writeFileSync(path.join(dir, "base.txt"), "base\n");
  git(dir, "add", "-A");
  git(dir, "commit", "-qm", "base");
  return dir;
}

function tempDir(t, prefix) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function makeContract(root, options = {}) {
  const contract = createContract(root, {
    goal: options.goal ?? "task",
    role: options.role ?? "coder",
    readOnly: Boolean(options.readOnly),
    scope: options.scope ?? ["**"],
    verify: options.verify ?? ["node --version"],
    maxFiles: 5,
    maxWrites: 10,
  });
  if (options.session !== undefined && options.session !== null) {
    contract.session_id = String(options.session);
  }
  if (Array.isArray(options.aliases) && options.aliases.length) {
    contract.aliases = options.aliases.map(String);
  }
  saveContract(root, contract);
  return contract;
}

function makeWork(root, options = {}) {
  const work = makeContract(root, {
    goal: options.goal ?? "work",
    role: options.role ?? "coder",
    session: options.session === undefined ? "work-session" : options.session,
    aliases: options.aliases,
  });
  writeJson(path.join(runDir(root, work.id), "result.json"), {
    version: 1,
    id: work.id,
    verdict: "done",
    git: { head: options.head ?? git(root, "rev-parse", "HEAD") },
  });
  return work;
}

function makeReviewer(root, options = {}) {
  return makeContract(root, {
    goal: options.goal ?? "review",
    role: options.role ?? "reviewer",
    readOnly: options.readOnly === undefined ? true : options.readOnly,
    session: options.session === undefined ? "review-session" : options.session,
    aliases: options.aliases,
  });
}

function problemsOf(result) {
  return result.problems.join("\n");
}

test("review: a read-only run in another session at the work head validates and records", (t) => {
  const root = tempRepo(t);
  const work = makeWork(root);
  const reviewer = makeReviewer(root);

  const validation = validateReview(root, { work, reviewer });
  assert.equal(validation.ok, true, problemsOf(validation));
  assert.deepEqual(validation.problems, []);
  assert.equal(validation.head, git(root, "rev-parse", "HEAD"));

  const built = buildReview(root, {
    work,
    reviewer,
    verdict: " PASS ",
    reason: "  tests cover the retry path  ",
  });
  assert.equal(built.ok, true, problemsOf(built));
  assert.equal(built.record.verdict, "pass");
  assert.equal(built.record.reason, "tests cover the retry path");
  assert.equal(built.record.head, validation.head);
  assert.equal(built.record.approachHash, null);
  assert.equal(built.record.version, 1);
  assert.match(built.record.createdAt, /^\d{4}-\d{2}-\d{2}T/);
  assert.deepEqual(built.record.reviewer, {
    run: reviewer.id,
    role: "reviewer",
    session: "review-session",
    sessions: ["review-session"],
  });
  assert.deepEqual(built.record.work, {
    run: work.id,
    role: "coder",
    session: "work-session",
    sessions: ["work-session"],
  });

  const saved = recordReview(root, {
    work,
    reviewer,
    verdict: "pass",
    reason: "tests cover the retry path",
  });
  assert.equal(saved.ok, true, problemsOf(saved));
  assert.equal(saved.path, reviewPath(root, reviewer.id));
  assert.deepEqual(JSON.parse(fs.readFileSync(saved.path, "utf8")), saved.record);
  assert.deepEqual(loadReview(root, reviewer.id), saved.record);
});

test("review: the record keeps every session that identified each run", (t) => {
  const root = tempRepo(t);
  const work = makeWork(root, { aliases: ["work-worker"] });
  const reviewer = makeReviewer(root, { aliases: ["review-worker"] });

  const built = buildReview(root, { work, reviewer, verdict: "pass", reason: "checked" });
  assert.equal(built.ok, true, problemsOf(built));
  assert.deepEqual(built.record.reviewer.sessions, ["review-session", "review-worker"]);
  assert.deepEqual(built.record.work.sessions, ["work-session", "work-worker"]);
  assert.equal(built.record.reviewer.session, "review-session");
  assert.equal(built.record.work.session, "work-session");
});

test("review: the reviewer contract must be read-only", (t) => {
  const root = tempRepo(t);
  const work = makeWork(root);
  const reviewer = makeReviewer(root, { readOnly: false });

  const result = validateReview(root, { work, reviewer });
  assert.equal(result.ok, false);
  assert.match(problemsOf(result), /not a read-only contract/);
});

test("review: the reviewer session must not belong to the work run", (t) => {
  const root = tempRepo(t);
  const work = makeWork(root, { session: "shared-session" });

  const same = makeReviewer(root, { session: "shared-session" });
  const sameResult = validateReview(root, { work, reviewer: same });
  assert.equal(sameResult.ok, false);
  assert.match(problemsOf(sameResult), /must be a different session/);

  const aliased = makeReviewer(root, { session: "review-session", aliases: ["shared-session"] });
  const aliasResult = validateReview(root, { work, reviewer: aliased });
  assert.equal(aliasResult.ok, false);
  assert.match(problemsOf(aliasResult), /must be a different session/);
});

test("review: both runs need a session before independence can be claimed", (t) => {
  const root = tempRepo(t);
  const work = makeWork(root);

  const manualReviewer = makeReviewer(root, { session: null });
  const noReviewer = validateReview(root, { work, reviewer: manualReviewer });
  assert.equal(noReviewer.ok, false);
  assert.match(problemsOf(noReviewer), /reviewer run .* has no session/);

  const manualWork = makeWork(root, { goal: "manual work", session: null });
  const reviewer = makeReviewer(root, { goal: "bound review" });
  const noWork = validateReview(root, { work: manualWork, reviewer });
  assert.equal(noWork.ok, false);
  assert.match(problemsOf(noWork), /work run .* has no session/);
});

test("review: a run cannot review itself", (t) => {
  const root = tempRepo(t);
  const reviewer = makeReviewer(root);

  const result = validateReview(root, { work: reviewer, reviewer });
  assert.equal(result.ok, false);
  assert.match(problemsOf(result), /is the work run/);
});

test("review: tracked changes make the tree dirty, untracked scratch files do not", (t) => {
  const root = tempRepo(t);
  const work = makeWork(root);
  const reviewer = makeReviewer(root);

  fs.writeFileSync(path.join(root, "scratch.txt"), "notes\n");
  const scratch = validateReview(root, { work, reviewer });
  assert.equal(scratch.ok, true, problemsOf(scratch));

  fs.writeFileSync(path.join(root, "base.txt"), "changed\n");
  const dirty = validateReview(root, { work, reviewer });
  assert.equal(dirty.ok, false);
  assert.match(problemsOf(dirty), /working tree is not clean: 1 tracked path\(s\) modified \(base\.txt\)/);
});

test("review: the reviewer must start at the head under review", (t) => {
  const root = tempRepo(t);
  const reviewer = makeReviewer(root, { goal: "early review" });

  fs.writeFileSync(path.join(root, "next.txt"), "next\n");
  git(root, "add", "-A");
  git(root, "commit", "-qm", "next");
  const work = makeWork(root);

  const result = validateReview(root, { work, reviewer });
  assert.equal(result.ok, false);
  assert.match(problemsOf(result), /reviewer started at .*head under review/);
});

test("review: HEAD moving after the reviewer started is refused", (t) => {
  const root = tempRepo(t);
  const work = makeWork(root);
  const reviewer = makeReviewer(root);

  fs.writeFileSync(path.join(root, "next.txt"), "next\n");
  git(root, "add", "-A");
  git(root, "commit", "-qm", "next");

  const result = validateReview(root, { work, reviewer });
  assert.equal(result.ok, false);
  assert.match(problemsOf(result), /HEAD is .*head under review/);
});

test("review: an explicit head must match the work run's recorded head", (t) => {
  const root = tempRepo(t);
  const work = makeWork(root);
  const reviewer = makeReviewer(root);

  const result = validateReview(root, { work, reviewer, head: "0".repeat(40) });
  assert.equal(result.ok, false);
  assert.match(problemsOf(result), /requested head .* does not match work run/);
});

test("review: a fail verdict is a valid record", (t) => {
  const root = tempRepo(t);
  const work = makeWork(root);
  const reviewer = makeReviewer(root);

  const built = buildReview(root, {
    work,
    reviewer,
    verdict: "fail",
    reason: "the rollback path has no test",
  });
  assert.equal(built.ok, true, problemsOf(built));
  assert.equal(built.record.verdict, "fail");
  assert.equal(built.record.reason, "the rollback path has no test");

  const saved = recordReview(root, {
    work,
    reviewer,
    verdict: "fail",
    reason: "the rollback path has no test",
  });
  assert.equal(saved.ok, true, problemsOf(saved));
  assert.equal(loadReview(root, reviewer.id).verdict, "fail");
});

test("review: an unknown verdict or a blank reason is refused", (t) => {
  const root = tempRepo(t);
  const work = makeWork(root);
  const reviewer = makeReviewer(root);

  const verdict = buildReview(root, { work, reviewer, verdict: "maybe", reason: "looks fine" });
  assert.equal(verdict.ok, false);
  assert.match(problemsOf(verdict), new RegExp(`verdict must be one of: ${REVIEW_VERDICTS.join(", ")}`));

  const reason = buildReview(root, { work, reviewer, verdict: "pass", reason: "   " });
  assert.equal(reason.ok, false);
  assert.match(problemsOf(reason), /reason must be a non-empty string/);

  const missing = buildReview(root, { work, reviewer });
  assert.equal(missing.ok, false);
  assert.match(problemsOf(missing), /verdict must be one of/);
  assert.match(problemsOf(missing), /reason must be a non-empty string/);
});

test("review: the approach hash is optional and passed through", (t) => {
  const root = tempRepo(t);
  const work = makeWork(root);
  const reviewer = makeReviewer(root);

  const absent = buildReview(root, { work, reviewer, verdict: "pass", reason: "looks fine" });
  assert.equal(absent.ok, true, problemsOf(absent));
  assert.equal(absent.record.approachHash, null);

  const present = buildReview(root, {
    work,
    reviewer,
    verdict: "pass",
    reason: "looks fine",
    approachHash: "  abc123  ",
  });
  assert.equal(present.ok, true, problemsOf(present));
  assert.equal(present.record.approachHash, "abc123");

  const invalid = buildReview(root, {
    work,
    reviewer,
    verdict: "pass",
    reason: "looks fine",
    approachHash: 42,
  });
  assert.equal(invalid.ok, false);
  assert.match(problemsOf(invalid), /approachHash must be a string/);
});

test("review: recording twice is refused unless overwrite is explicit", (t) => {
  const root = tempRepo(t);
  const work = makeWork(root);
  const reviewer = makeReviewer(root);

  const first = recordReview(root, { work, reviewer, verdict: "pass", reason: "verified" });
  assert.equal(first.ok, true, problemsOf(first));
  const original = fs.readFileSync(first.path, "utf8");

  const second = recordReview(root, { work, reviewer, verdict: "fail", reason: "changed my mind" });
  assert.equal(second.ok, false);
  assert.match(problemsOf(second), /already recorded/);
  assert.equal(fs.readFileSync(first.path, "utf8"), original);

  const replaced = recordReview(root, {
    work,
    reviewer,
    verdict: "fail",
    reason: "changed my mind",
    overwrite: true,
  });
  assert.equal(replaced.ok, true, problemsOf(replaced));
  assert.equal(loadReview(root, reviewer.id).verdict, "fail");
});

test("review: an invalid review writes nothing", (t) => {
  const root = tempRepo(t);
  const work = makeWork(root);
  const reviewer = makeReviewer(root);

  const saved = recordReview(root, { work, reviewer, verdict: "maybe", reason: "unclear" });
  assert.equal(saved.ok, false);
  assert.equal(fs.existsSync(reviewPath(root, reviewer.id)), false);
});

test("review: a non-git checkout cannot prove a clean tree or a head", (t) => {
  const root = tempDir(t, "ratchet-review-nogit-");
  const work = makeContract(root, { goal: "work", session: "work-session" });
  const reviewer = makeContract(root, {
    goal: "review",
    role: "reviewer",
    readOnly: true,
    session: "review-session",
  });

  const result = validateReview(root, { work, reviewer });
  assert.equal(result.ok, false);
  assert.match(problemsOf(result), /not a git repository/);
  assert.match(problemsOf(result), /cannot resolve the head under review/);
});

test("review: loadReview is empty for an absent or foreign artifact", (t) => {
  const root = tempRepo(t);
  assert.equal(loadReview(root, "missing"), null);

  const file = reviewPath(root, "foreign");
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, JSON.stringify({ version: 999, verdict: "pass" }));
  assert.equal(loadReview(root, "foreign"), null);
});

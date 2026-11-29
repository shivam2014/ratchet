import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";

import {
  fastForwardMerge,
  incomingPaths,
  inspectMerge,
  mergeRecordPath,
  outsideScope,
  validateReview,
} from "../lib/merge.mjs";

function run(root, args) {
  const result = spawnSync("git", args, { cwd: root, encoding: "utf8" });
  if (result.status !== 0) {
    throw new Error(`git ${args.join(" ")} failed: ${result.stderr || result.stdout}`);
  }
  return String(result.stdout || "").trim();
}

function write(root, file, text) {
  const target = path.join(root, file);
  fs.mkdirSync(path.dirname(target), { recursive: true });
  fs.writeFileSync(target, text);
}

/** A repo with a base commit on its default branch. */
function repo(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ratchet-merge-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  run(dir, ["init", "-q"]);
  run(dir, ["config", "user.email", "test@example.com"]);
  run(dir, ["config", "user.name", "test"]);
  run(dir, ["config", "commit.gpgsign", "false"]);
  write(dir, "src/a.txt", "a\n");
  write(dir, "docs/readme.md", "readme\n");
  run(dir, ["add", "-A"]);
  run(dir, ["commit", "-qm", "base"]);
  return {
    dir,
    main: run(dir, ["symbolic-ref", "--short", "HEAD"]),
    base: run(dir, ["rev-parse", "HEAD"]),
  };
}

function commitOnBranch(dir, name, files) {
  run(dir, ["checkout", "-q", "-b", name]);
  for (const [file, text] of Object.entries(files)) write(dir, file, text);
  run(dir, ["add", "-A"]);
  run(dir, ["commit", "-qm", `on ${name}`]);
  return run(dir, ["rev-parse", "HEAD"]);
}

function contract(scope = ["src/**"], id = "run-1") {
  return { id, scope };
}

test("merge: a clean branch fast-forwards and exposes only incoming paths", (t) => {
  const { dir, main, base } = repo(t);
  const head = commitOnBranch(dir, "feature", { "src/a.txt": "changed\n", "src/b.txt": "new\n" });
  run(dir, ["checkout", "-q", main]);

  const plan = inspectMerge(dir, { branch: "feature", contract: contract() });

  assert.equal(plan.ok, true, plan.errors.join("; "));
  assert.equal(plan.onto, main);
  assert.equal(plan.from, base);
  assert.equal(plan.to, head);
  assert.equal(plan.clean, true);
  assert.equal(plan.upToDate, false);
  assert.deepEqual(plan.dirty, []);
  assert.deepEqual(plan.paths, ["src/a.txt", "src/b.txt"]);
  assert.deepEqual(plan.outside, []);
  assert.equal(plan.review, null);
});

test("merge: a successful fast-forward writes the provenance record", (t) => {
  const { dir, main, base } = repo(t);
  const head = commitOnBranch(dir, "feature", { "src/a.txt": "changed\n" });
  run(dir, ["checkout", "-q", main]);
  const record = contract();
  const recordPath = mergeRecordPath(dir, record);
  assert.equal(fs.existsSync(recordPath), false);

  const result = fastForwardMerge(dir, {
    branch: "feature",
    contract: record,
    review: { by: " Ada ", verdict: "approved", at: "2026-11-29T10:00:00Z", note: " ok " },
  });

  assert.equal(result.ok, true, result.errors.join("; "));
  assert.equal(result.merged, true);
  assert.equal(result.head, head);
  assert.equal(run(dir, ["rev-parse", "HEAD"]), head);
  assert.equal(result.recordPath, recordPath);
  assert.equal(fs.existsSync(recordPath), true);

  const stored = JSON.parse(fs.readFileSync(recordPath, "utf8"));
  assert.equal(stored.version, 1);
  assert.equal(stored.branch, "feature");
  assert.equal(stored.onto, main);
  assert.equal(stored.from, base);
  assert.equal(stored.to, head);
  assert.deepEqual(stored.paths, ["src/a.txt"]);
  assert.equal(stored.contract, "run-1");
  assert.deepEqual(stored.review, {
    by: "Ada",
    verdict: "approved",
    at: "2026-11-29T10:00:00.000Z",
    note: "ok",
    ref: null,
  });
  assert.equal(Number.isNaN(Date.parse(stored.mergedAt)), false);
});

test("merge: a dirty tree refuses before git changes anything", (t) => {
  const { dir, main, base } = repo(t);
  commitOnBranch(dir, "feature", { "src/a.txt": "changed\n" });
  run(dir, ["checkout", "-q", main]);
  write(dir, "src/a.txt", "local edit\n");
  const record = contract();

  const result = fastForwardMerge(dir, { branch: "feature", contract: record });

  assert.equal(result.ok, false);
  assert.equal(result.merged, false);
  assert.match(result.errors.join("; "), /working tree is not clean/);
  assert.deepEqual(result.dirty, ["src/a.txt"]);
  assert.equal(run(dir, ["rev-parse", "HEAD"]), base);
  assert.equal(fs.existsSync(mergeRecordPath(dir, record)), false);
});

test("merge: an untracked file also counts as a dirty tree", (t) => {
  const { dir, main } = repo(t);
  commitOnBranch(dir, "feature", { "src/a.txt": "changed\n" });
  run(dir, ["checkout", "-q", main]);
  write(dir, "notes.txt", "not committed\n");

  const plan = inspectMerge(dir, { branch: "feature", contract: contract() });

  assert.equal(plan.ok, false);
  assert.equal(plan.clean, false);
  assert.deepEqual(plan.dirty, ["notes.txt"]);
  assert.match(plan.errors.join("; "), /working tree is not clean/);
});

test("merge: a branch that is not an ancestor is refused", (t) => {
  const { dir, main } = repo(t);
  commitOnBranch(dir, "feature", { "src/a.txt": "feature\n" });
  run(dir, ["checkout", "-q", main]);
  write(dir, "src/main-only.txt", "main\n");
  run(dir, ["add", "-A"]);
  run(dir, ["commit", "-qm", "main moves"]);
  const head = run(dir, ["rev-parse", "HEAD"]);
  const record = contract();

  const result = fastForwardMerge(dir, { branch: "feature", contract: record });

  assert.equal(result.ok, false);
  assert.equal(result.merged, false);
  assert.match(result.errors.join("; "), /cannot fast-forward/);
  assert.equal(run(dir, ["rev-parse", "HEAD"]), head);
  assert.equal(fs.existsSync(mergeRecordPath(dir, record)), false);
});

test("merge: an incoming path outside the contract scope is refused", (t) => {
  const { dir, main, base } = repo(t);
  commitOnBranch(dir, "feature", { "src/a.txt": "changed\n", "docs/readme.md": "changed\n" });
  run(dir, ["checkout", "-q", main]);
  const record = contract(["src/**"]);

  const result = fastForwardMerge(dir, { branch: "feature", contract: record });

  assert.equal(result.ok, false);
  assert.equal(result.merged, false);
  assert.deepEqual(result.paths, ["docs/readme.md", "src/a.txt"]);
  assert.deepEqual(result.outside, ["docs/readme.md"]);
  assert.match(result.errors.join("; "), /outside the contract scope/);
  assert.equal(run(dir, ["rev-parse", "HEAD"]), base);
  assert.equal(fs.existsSync(mergeRecordPath(dir, record)), false);
});

test("merge: a missing contract refuses the merge", (t) => {
  const { dir, main } = repo(t);
  commitOnBranch(dir, "feature", { "src/a.txt": "changed\n" });
  run(dir, ["checkout", "-q", main]);

  const plan = inspectMerge(dir, { branch: "feature" });

  assert.equal(plan.ok, false);
  assert.match(plan.errors.join("; "), /contract is required/);
});

test("merge: an empty scope allows no path", () => {
  assert.deepEqual(outsideScope(["src/a.txt"], { scope: [] }), ["src/a.txt"]);
  assert.deepEqual(outsideScope(["src/a.txt"], { scope: ["src/**"] }), []);
});

test("merge: a missing branch, the current branch, and a detached HEAD are refused", (t) => {
  const { dir, main } = repo(t);
  commitOnBranch(dir, "feature", { "src/a.txt": "changed\n" });
  run(dir, ["checkout", "-q", main]);
  const record = contract();

  const missing = inspectMerge(dir, { branch: "nope", contract: record });
  assert.equal(missing.ok, false);
  assert.match(missing.errors.join("; "), /was not found/);

  const same = inspectMerge(dir, { branch: main, contract: record });
  assert.equal(same.ok, false);
  assert.match(same.errors.join("; "), /is the current branch/);

  run(dir, ["checkout", "-q", "--detach"]);
  const detached = inspectMerge(dir, { branch: "feature", contract: record });
  assert.equal(detached.ok, false);
  assert.match(detached.errors.join("; "), /HEAD is detached/);
});

test("merge: outside a git repo nothing can be merged", (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ratchet-merge-plain-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));

  const plan = inspectMerge(dir, { branch: "feature", contract: contract() });

  assert.equal(plan.ok, false);
  assert.match(plan.errors.join("; "), /not a git repository/);
});

test("merge: an up-to-date branch is a no-op with no record", (t) => {
  const { dir, main, base } = repo(t);
  run(dir, ["checkout", "-q", "-b", "feature"]);
  run(dir, ["checkout", "-q", main]);
  const record = contract();

  const plan = inspectMerge(dir, { branch: "feature", contract: record });
  assert.equal(plan.ok, true, plan.errors.join("; "));
  assert.equal(plan.upToDate, true);
  assert.deepEqual(plan.paths, []);

  const result = fastForwardMerge(dir, { branch: "feature", contract: record });
  assert.equal(result.ok, true, result.errors.join("; "));
  assert.equal(result.merged, false);
  assert.equal(result.record, null);
  assert.equal(run(dir, ["rev-parse", "HEAD"]), base);
  assert.equal(fs.existsSync(mergeRecordPath(dir, record)), false);
});

test("merge: review records are validated and normalised", () => {
  assert.deepEqual(validateReview(undefined), { ok: true, errors: [], value: null });

  const empty = validateReview({});
  assert.equal(empty.ok, false);
  assert.match(empty.errors.join("; "), /review.by/);
  assert.match(empty.errors.join("; "), /review.verdict/);

  const badVerdict = validateReview({ by: "Ada", verdict: "lgtm" });
  assert.equal(badVerdict.ok, false);
  assert.match(badVerdict.errors.join("; "), /review.verdict must be one of/);

  const badAt = validateReview({ by: "Ada", verdict: "approved", at: "yesterday" });
  assert.equal(badAt.ok, false);
  assert.match(badAt.errors.join("; "), /review.at must be an ISO date/);

  const unknown = validateReview({ by: "Ada", verdict: "approved", reason: "typo" });
  assert.equal(unknown.ok, false);
  assert.match(unknown.errors.join("; "), /review.reason is not a known field/);

  const blankNote = validateReview({ by: "Ada", verdict: "approved", note: "  " });
  assert.equal(blankNote.ok, false);
  assert.match(blankNote.errors.join("; "), /review.note/);

  const valid = validateReview({
    by: " Ada ",
    verdict: "approved",
    at: "2026-11-29T10:00:00Z",
    note: " ok ",
    ref: " review.json ",
  });
  assert.equal(valid.ok, true, valid.errors.join("; "));
  assert.deepEqual(valid.value, {
    by: "Ada",
    verdict: "approved",
    at: "2026-11-29T10:00:00.000Z",
    note: "ok",
    ref: "review.json",
  });
});

test("merge: a changes-requested review refuses the merge", (t) => {
  const { dir, main, base } = repo(t);
  commitOnBranch(dir, "feature", { "src/a.txt": "changed\n" });
  run(dir, ["checkout", "-q", main]);
  const record = contract();

  const result = fastForwardMerge(dir, {
    branch: "feature",
    contract: record,
    review: { by: "Ada", verdict: "changes-requested" },
  });

  assert.equal(result.ok, false);
  assert.equal(result.merged, false);
  assert.match(result.errors.join("; "), /changes-requested/);
  assert.equal(run(dir, ["rev-parse", "HEAD"]), base);
  assert.equal(fs.existsSync(mergeRecordPath(dir, record)), false);
});

test("merge: a rename contributes both the old and the new path", (t) => {
  const { dir, main, base } = repo(t);
  run(dir, ["checkout", "-q", "-b", "feature"]);
  run(dir, ["mv", "docs/readme.md", "docs/guide.md"]);
  run(dir, ["commit", "-qm", "rename"]);
  const head = run(dir, ["rev-parse", "HEAD"]);
  run(dir, ["checkout", "-q", main]);

  assert.deepEqual(incomingPaths(dir, base, head), ["docs/guide.md", "docs/readme.md"]);

  const plan = inspectMerge(dir, { branch: "feature", contract: contract(["docs/**"]) });
  assert.equal(plan.ok, true, plan.errors.join("; "));
  assert.deepEqual(plan.paths, ["docs/guide.md", "docs/readme.md"]);
});

test("merge: the record lives in the run directory and falls back safely", () => {
  const root = path.resolve(os.tmpdir(), "ratchet-merge-record");
  assert.equal(
    mergeRecordPath(root, { id: "run-1" }),
    path.join(root, ".ratchet", "runs", "run-1", "merge.json"),
  );
  assert.equal(mergeRecordPath(root, null), path.join(root, ".ratchet", "merge.json"));
  assert.equal(
    mergeRecordPath(root, { id: "../../escape" }),
    path.join(root, ".ratchet", "merge.json"),
  );
});

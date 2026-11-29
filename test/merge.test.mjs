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
  mergeHistoryPath,
  mergeRecordPath,
  outsideScope,
  validateReview,
} from "../lib/merge.mjs";

const BIN = path.join(import.meta.dirname, "..", "bin", "ratchet.mjs");

function run(root, args) {
  const result = spawnSync("git", args, { cwd: root, encoding: "utf8" });
  if (result.status !== 0) {
    throw new Error(`git ${args.join(" ")} failed: ${result.stderr || result.stdout}`);
  }
  return String(result.stdout || "").trim();
}

function ratchet(root, args) {
  return spawnSync(process.execPath, [BIN, ...args], { cwd: root, encoding: "utf8" });
}

function write(root, file, text) {
  const target = path.join(root, file);
  fs.mkdirSync(path.dirname(target), { recursive: true });
  fs.writeFileSync(target, text);
}

function readJson(file) {
  return JSON.parse(fs.readFileSync(file, "utf8"));
}

function readJsonl(file) {
  return fs
    .readFileSync(file, "utf8")
    .split("\n")
    .filter(Boolean)
    .map((line) => JSON.parse(line));
}

/**
 * A repo with a base commit on its default branch. `.ratchet` runtime state is
 * ignored, so a contract can live beside the merge without dirtying the tree.
 */
function repo(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ratchet-merge-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  run(dir, ["init", "-q"]);
  run(dir, ["config", "user.email", "test@example.com"]);
  run(dir, ["config", "user.name", "test"]);
  run(dir, ["config", "commit.gpgsign", "false"]);
  write(dir, "src/a.txt", "a\n");
  write(dir, "docs/readme.md", "readme\n");
  write(dir, ".ratchet/.gitignore", "runs/\ncurrent\nevents.jsonl\nlast-check.json\ninstall.json\nci-cache.json\nstate.lock\n");
  write(
    dir,
    ".ratchet/config.json",
    JSON.stringify(
      {
        version: 1,
        checks: [{ id: "test", cmd: "node --version" }],
        post: [],
        defaults: { maxFiles: 12, maxWrites: 60, deny: [".env"] },
      },
      null,
      2,
    ),
  );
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

/**
 * A live contract on disk. Merge rules come from this file, never from the
 * object a caller passes, so tests can also forge an in-memory copy.
 */
function writeContract(root, overrides = {}) {
  const id = overrides.id ?? "run-1";
  const contract = {
    version: 1,
    id,
    root: path.resolve(root),
    goal: overrides.goal ?? "merge test",
    role: overrides.role ?? "coder",
    createdAt: overrides.createdAt ?? new Date().toISOString(),
    baseCommit: overrides.baseCommit ?? run(root, ["rev-parse", "HEAD"]),
    ...(overrides.readOnly ? { readOnly: true } : {}),
    scope: overrides.scope ?? ["src/**"],
    deny: overrides.deny ?? [],
    gates: overrides.gates ?? [],
    budgets: overrides.budgets ?? { maxFiles: 12, maxWrites: 120 },
    verify: overrides.verify ?? [],
    checksLock: null,
  };
  write(root, path.join(".ratchet", "runs", id, "contract.json"), JSON.stringify(contract, null, 2) + "\n");
  write(root, path.join(".ratchet", "current"), id + "\n");
  return contract;
}

function ledgerRows(root, id = "run-1") {
  const file = path.join(root, ".ratchet", "runs", id, "events.jsonl");
  if (!fs.existsSync(file)) return [];
  return fs
    .readFileSync(file, "utf8")
    .split("\n")
    .filter(Boolean)
    .map((line) => JSON.parse(line));
}

test("merge: a clean branch fast-forwards and exposes only incoming paths", (t) => {
  const { dir, main, base } = repo(t);
  const contract = writeContract(dir);
  const head = commitOnBranch(dir, "feature", { "src/a.txt": "changed\n", "src/b.txt": "new\n" });
  run(dir, ["checkout", "-q", main]);

  const plan = inspectMerge(dir, { branch: "feature", contract });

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
  const contract = writeContract(dir);
  const head = commitOnBranch(dir, "feature", { "src/a.txt": "changed\n" });
  run(dir, ["checkout", "-q", main]);
  const recordPath = mergeRecordPath(dir, contract);
  assert.equal(fs.existsSync(recordPath), false);

  const result = fastForwardMerge(dir, {
    branch: "feature",
    contract,
    review: { by: " Ada ", verdict: "approved", at: "2026-11-29T10:00:00Z", note: " ok " },
  });

  assert.equal(result.ok, true, result.errors.join("; "));
  assert.equal(result.merged, true);
  assert.equal(result.head, head);
  assert.equal(run(dir, ["rev-parse", "HEAD"]), head);
  assert.equal(result.recordPath, recordPath);
  assert.equal(fs.existsSync(recordPath), true);

  const stored = readJson(recordPath);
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

test("merge: a second fast-forward keeps the first provenance record", (t) => {
  const { dir, main, base } = repo(t);
  const contract = writeContract(dir);
  const first = commitOnBranch(dir, "feature-a", { "src/a.txt": "changed\n" });
  run(dir, ["checkout", "-q", main]);

  const one = fastForwardMerge(dir, { branch: "feature-a", contract });
  assert.equal(one.ok, true, one.errors.join("; "));
  assert.equal(one.merged, true);

  run(dir, ["checkout", "-q", "-b", "feature-b", "feature-a"]);
  write(dir, "src/b.ts", "b\n");
  run(dir, ["add", "-A"]);
  run(dir, ["commit", "-qm", "on feature-b"]);
  const second = run(dir, ["rev-parse", "HEAD"]);
  run(dir, ["checkout", "-q", main]);

  const two = fastForwardMerge(dir, { branch: "feature-b", contract });
  assert.equal(two.ok, true, two.errors.join("; "));
  assert.equal(two.merged, true);
  assert.equal(two.head, second);

  const recordFile = mergeRecordPath(dir, contract);
  const historyFile = mergeHistoryPath(dir, contract);
  const runDirectory = path.join(dir, ".ratchet", "runs", "run-1");
  assert.equal(path.dirname(recordFile), runDirectory);
  assert.equal(path.dirname(historyFile), runDirectory);

  // The single-record file still reads as one record, and it is the latest one.
  const latest = readJson(recordFile);
  assert.equal(latest.version, 1);
  assert.equal(latest.branch, "feature-b");
  assert.equal(latest.from, first);
  assert.equal(latest.to, second);
  assert.deepEqual(latest.paths, ["src/b.ts"]);

  // The history keeps both merges in order, and the two records join up.
  const history = readJsonl(historyFile);
  assert.equal(history.length, 2);
  assert.equal(history[0].branch, "feature-a");
  assert.equal(history[0].from, base);
  assert.equal(history[0].to, first);
  assert.deepEqual(history[0].paths, ["src/a.txt"]);
  assert.equal(history[1].branch, "feature-b");
  assert.deepEqual(history[1], latest);
  assert.equal(history[1].from, history[0].to);
});

test("merge: an older single record is carried into the history", (t) => {
  const { dir, main, base } = repo(t);
  const contract = writeContract(dir);
  const older = {
    version: 1,
    branch: "legacy",
    onto: main,
    from: base,
    to: base,
    paths: ["src/legacy.txt"],
    review: null,
    contract: "run-1",
    mergedAt: "2026-01-01T00:00:00.000Z",
  };
  write(dir, path.join(".ratchet", "runs", "run-1", "merge.json"), JSON.stringify(older, null, 2) + "\n");

  const head = commitOnBranch(dir, "feature", { "src/a.txt": "changed\n" });
  run(dir, ["checkout", "-q", main]);
  const result = fastForwardMerge(dir, { branch: "feature", contract });
  assert.equal(result.ok, true, result.errors.join("; "));
  assert.equal(result.merged, true);

  const history = readJsonl(mergeHistoryPath(dir, contract));
  assert.equal(history.length, 2);
  assert.deepEqual(history[0], older);
  assert.equal(history[1].branch, "feature");
  assert.equal(history[1].to, head);
});

test("merge: a failed history write is reported and keeps the latest record", (t) => {
  const { dir, main } = repo(t);
  const contract = writeContract(dir);
  fs.mkdirSync(mergeHistoryPath(dir, contract), { recursive: true });
  const head = commitOnBranch(dir, "feature", { "src/a.txt": "changed\n" });
  run(dir, ["checkout", "-q", main]);

  const result = fastForwardMerge(dir, { branch: "feature", contract });

  assert.equal(result.merged, true);
  assert.equal(result.ok, false);
  assert.match(result.errors.join("; "), /merge history was not written/);
  assert.equal(result.record.to, head);
  assert.equal(readJson(mergeRecordPath(dir, contract)).to, head);
});

test("merge: a clean fast-forward appears in the ledger done reads", (t) => {
  const { dir, main } = repo(t);
  const contract = writeContract(dir, {
    verify: [{ id: "verify-1", cmd: "node --version" }],
  });
  commitOnBranch(dir, "feature", { "src/a.txt": "changed\n" });
  run(dir, ["checkout", "-q", main]);

  const result = fastForwardMerge(dir, { branch: "feature", contract });
  assert.equal(result.ok, true, result.errors.join("; "));
  assert.equal(result.merged, true);

  const row = ledgerRows(dir).find((entry) => entry.tool === "merge");
  assert.ok(row, "a successful merge writes a ledger row");
  assert.equal(row.op, "write");
  assert.equal(row.decision, "allow");
  assert.deepEqual(row.paths, ["src/a.txt"]);

  const check = ratchet(dir, ["check"]);
  assert.equal(check.status, 0, check.stderr);

  const done = ratchet(dir, ["done"]);
  assert.equal(done.status, 0, done.stderr);
  assert.match(done.stdout, /changed: 1 path\(s\), all in scope \(1 observed, 0 unobserved\)/);
});

test("merge: the CLI fast-forwards a writable contract and done certifies it", (t) => {
  const { dir, main } = repo(t);
  const started = ratchet(dir, [
    "task",
    "start",
    "--role",
    "coder",
    "--goal",
    "merge a branch",
    "--scope",
    "src/**",
    "--verify",
    "node --version",
  ]);
  assert.equal(started.status, 0, started.stderr);
  const id = fs.readFileSync(path.join(dir, ".ratchet", "current"), "utf8").trim();
  commitOnBranch(dir, "feature", { "src/a.txt": "changed\n" });
  run(dir, ["checkout", "-q", main]);

  const merged = ratchet(dir, ["merge", "--branch", "feature"]);
  assert.equal(merged.status, 0, merged.stderr);
  assert.match(merged.stdout, /merged:  HEAD is now/);

  const row = ledgerRows(dir, id).find((entry) => entry.tool === "merge");
  assert.ok(row, "the CLI merge writes a ledger row");
  assert.deepEqual(row.paths, ["src/a.txt"]);

  const check = ratchet(dir, ["check"]);
  assert.equal(check.status, 0, check.stderr);
  const done = ratchet(dir, ["done"]);
  assert.equal(done.status, 0, done.stderr);
  assert.match(done.stdout, /changed: 1 path\(s\), all in scope \(1 observed, 0 unobserved\)/);
});

test("merge: a read-only contract cannot merge denied or guard-state paths", (t) => {
  const { dir, main, base } = repo(t);
  const contract = writeContract(dir, { readOnly: true, scope: ["**"], deny: [".env"] });
  const feature = commitOnBranch(dir, "feature", {
    ".env": "SECRET=1\n",
    ".ratchet/config.json": "{}\n",
  });
  run(dir, ["checkout", "-q", main]);

  const result = fastForwardMerge(dir, { branch: "feature", contract });

  assert.equal(result.ok, false);
  assert.equal(result.merged, false);
  assert.match(result.errors.join("; "), /read-only/);
  assert.match(result.errors.join("; "), /denied by the contract/);
  assert.match(result.errors.join("; "), /guard state/);
  assert.equal(run(dir, ["rev-parse", "HEAD"]), base);
  assert.notEqual(feature, base);
  assert.equal(fs.existsSync(mergeRecordPath(dir, contract)), false);
  assert.equal(ledgerRows(dir).length, 0);
});

test("merge: denied paths and guard state are refused before git moves", (t) => {
  const { dir, main, base } = repo(t);
  const contract = writeContract(dir, { scope: ["**"], deny: [".env"] });
  commitOnBranch(dir, "feature", { ".env": "SECRET=1\n", ".ratchet/config.json": "{}\n" });
  run(dir, ["checkout", "-q", main]);

  const plan = inspectMerge(dir, { branch: "feature", contract });
  assert.equal(plan.ok, false);
  assert.deepEqual(plan.denied, [".env"]);
  assert.deepEqual(plan.guard, [".ratchet/config.json"]);
  assert.match(plan.errors.join("; "), /denied by the contract/);
  assert.match(plan.errors.join("; "), /guard state/);

  const result = fastForwardMerge(dir, { branch: "feature", contract });
  assert.equal(result.ok, false);
  assert.equal(result.merged, false);
  assert.equal(run(dir, ["rev-parse", "HEAD"]), base);
  assert.equal(fs.existsSync(mergeRecordPath(dir, contract)), false);
  assert.equal(ledgerRows(dir).length, 0);
});

test("merge: the stored contract wins over a forged in-memory copy", (t) => {
  const { dir, main, base } = repo(t);
  const contract = writeContract(dir, { scope: ["src/**"] });
  commitOnBranch(dir, "feature", { "docs/readme.md": "changed\n" });
  run(dir, ["checkout", "-q", main]);

  const forged = { ...contract, scope: ["**"], readOnly: false };
  const result = fastForwardMerge(dir, { branch: "feature", contract: forged });

  assert.equal(result.ok, false);
  assert.equal(result.merged, false);
  assert.deepEqual(result.outside, ["docs/readme.md"]);
  assert.match(result.errors.join("; "), /outside the contract scope/);
  assert.equal(run(dir, ["rev-parse", "HEAD"]), base);
  assert.equal(ledgerRows(dir).length, 0);
});

test("merge: a finished contract cannot authorize a merge", (t) => {
  const { dir, main, base } = repo(t);
  const contract = writeContract(dir);
  write(dir, path.join(".ratchet", "runs", "run-1", "result.json"), '{"verdict":"done"}\n');
  commitOnBranch(dir, "feature", { "src/a.txt": "changed\n" });
  run(dir, ["checkout", "-q", main]);

  const result = fastForwardMerge(dir, { branch: "feature", contract });

  assert.equal(result.ok, false);
  assert.equal(result.merged, false);
  assert.match(result.errors.join("; "), /finished/);
  assert.equal(run(dir, ["rev-parse", "HEAD"]), base);
  assert.equal(ledgerRows(dir).length, 0);
});

test("merge: a contract that is not live in this checkout is refused", (t) => {
  const { dir, main, base } = repo(t);
  const contract = writeContract(dir);
  fs.rmSync(path.join(dir, ".ratchet", "current"));
  commitOnBranch(dir, "feature", { "src/a.txt": "changed\n" });
  run(dir, ["checkout", "-q", main]);

  const result = fastForwardMerge(dir, { branch: "feature", contract });

  assert.equal(result.ok, false);
  assert.equal(result.merged, false);
  assert.match(result.errors.join("; "), /not live/);
  assert.equal(run(dir, ["rev-parse", "HEAD"]), base);
});

test("merge: incoming files count against the contract file budget", (t) => {
  const { dir, main, base } = repo(t);
  const contract = writeContract(dir, { budgets: { maxFiles: 1, maxWrites: 120 } });
  commitOnBranch(dir, "feature", { "src/a.txt": "changed\n", "src/b.txt": "new\n" });
  run(dir, ["checkout", "-q", main]);

  const result = fastForwardMerge(dir, { branch: "feature", contract });

  assert.equal(result.ok, false);
  assert.equal(result.merged, false);
  assert.match(result.errors.join("; "), /file budget/i);
  assert.equal(run(dir, ["rev-parse", "HEAD"]), base);
  assert.equal(fs.existsSync(mergeRecordPath(dir, contract)), false);
  assert.equal(ledgerRows(dir).length, 0);
});

test("merge: a dirty tree refuses before git changes anything", (t) => {
  const { dir, main, base } = repo(t);
  const contract = writeContract(dir);
  commitOnBranch(dir, "feature", { "src/a.txt": "changed\n" });
  run(dir, ["checkout", "-q", main]);
  write(dir, "src/a.txt", "local edit\n");

  const result = fastForwardMerge(dir, { branch: "feature", contract });

  assert.equal(result.ok, false);
  assert.equal(result.merged, false);
  assert.match(result.errors.join("; "), /working tree is not clean/);
  assert.deepEqual(result.dirty, ["src/a.txt"]);
  assert.equal(run(dir, ["rev-parse", "HEAD"]), base);
  assert.equal(fs.existsSync(mergeRecordPath(dir, contract)), false);
});

test("merge: an untracked file also counts as a dirty tree", (t) => {
  const { dir, main } = repo(t);
  const contract = writeContract(dir);
  commitOnBranch(dir, "feature", { "src/a.txt": "changed\n" });
  run(dir, ["checkout", "-q", main]);
  write(dir, "notes.txt", "not committed\n");

  const plan = inspectMerge(dir, { branch: "feature", contract });

  assert.equal(plan.ok, false);
  assert.equal(plan.clean, false);
  assert.deepEqual(plan.dirty, ["notes.txt"]);
  assert.match(plan.errors.join("; "), /working tree is not clean/);
});

test("merge: a branch that is not an ancestor is refused", (t) => {
  const { dir, main } = repo(t);
  const contract = writeContract(dir);
  commitOnBranch(dir, "feature", { "src/a.txt": "feature\n" });
  run(dir, ["checkout", "-q", main]);
  write(dir, "src/main-only.txt", "main\n");
  run(dir, ["add", "-A"]);
  run(dir, ["commit", "-qm", "main moves"]);
  const head = run(dir, ["rev-parse", "HEAD"]);

  const result = fastForwardMerge(dir, { branch: "feature", contract });

  assert.equal(result.ok, false);
  assert.equal(result.merged, false);
  assert.match(result.errors.join("; "), /cannot fast-forward/);
  assert.equal(run(dir, ["rev-parse", "HEAD"]), head);
  assert.equal(fs.existsSync(mergeRecordPath(dir, contract)), false);
});

test("merge: an incoming path outside the contract scope is refused", (t) => {
  const { dir, main, base } = repo(t);
  const contract = writeContract(dir, { scope: ["src/**"] });
  commitOnBranch(dir, "feature", { "src/a.txt": "changed\n", "docs/readme.md": "changed\n" });
  run(dir, ["checkout", "-q", main]);

  const result = fastForwardMerge(dir, { branch: "feature", contract });

  assert.equal(result.ok, false);
  assert.equal(result.merged, false);
  assert.deepEqual(result.paths, ["docs/readme.md", "src/a.txt"]);
  assert.deepEqual(result.outside, ["docs/readme.md"]);
  assert.match(result.errors.join("; "), /outside the contract scope/);
  assert.equal(run(dir, ["rev-parse", "HEAD"]), base);
  assert.equal(fs.existsSync(mergeRecordPath(dir, contract)), false);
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
  const contract = writeContract(dir);
  commitOnBranch(dir, "feature", { "src/a.txt": "changed\n" });
  run(dir, ["checkout", "-q", main]);

  const missing = inspectMerge(dir, { branch: "nope", contract });
  assert.equal(missing.ok, false);
  assert.match(missing.errors.join("; "), /was not found/);

  const same = inspectMerge(dir, { branch: main, contract });
  assert.equal(same.ok, false);
  assert.match(same.errors.join("; "), /is the current branch/);

  run(dir, ["checkout", "-q", "--detach"]);
  const detached = inspectMerge(dir, { branch: "feature", contract });
  assert.equal(detached.ok, false);
  assert.match(detached.errors.join("; "), /HEAD is detached/);
});

test("merge: outside a git repo nothing can be merged", (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ratchet-merge-plain-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));

  const plan = inspectMerge(dir, { branch: "feature", contract: { id: "run-1" } });

  assert.equal(plan.ok, false);
  assert.match(plan.errors.join("; "), /not a git repository/);
});

test("merge: an up-to-date branch is a no-op with no record or ledger row", (t) => {
  const { dir, main, base } = repo(t);
  const contract = writeContract(dir);
  run(dir, ["checkout", "-q", "-b", "feature"]);
  run(dir, ["checkout", "-q", main]);

  const plan = inspectMerge(dir, { branch: "feature", contract });
  assert.equal(plan.ok, true, plan.errors.join("; "));
  assert.equal(plan.upToDate, true);
  assert.deepEqual(plan.paths, []);

  const result = fastForwardMerge(dir, { branch: "feature", contract });
  assert.equal(result.ok, true, result.errors.join("; "));
  assert.equal(result.merged, false);
  assert.equal(result.record, null);
  assert.equal(result.ledger, null);
  assert.equal(run(dir, ["rev-parse", "HEAD"]), base);
  assert.equal(fs.existsSync(mergeRecordPath(dir, contract)), false);
  assert.equal(ledgerRows(dir).length, 0);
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
  const contract = writeContract(dir);
  commitOnBranch(dir, "feature", { "src/a.txt": "changed\n" });
  run(dir, ["checkout", "-q", main]);

  const result = fastForwardMerge(dir, {
    branch: "feature",
    contract,
    review: { by: "Ada", verdict: "changes-requested" },
  });

  assert.equal(result.ok, false);
  assert.equal(result.merged, false);
  assert.match(result.errors.join("; "), /changes-requested/);
  assert.equal(run(dir, ["rev-parse", "HEAD"]), base);
  assert.equal(fs.existsSync(mergeRecordPath(dir, contract)), false);
});

test("merge: a rename contributes both the old and the new path", (t) => {
  const { dir, main, base } = repo(t);
  const contract = writeContract(dir, { scope: ["docs/**"] });
  run(dir, ["checkout", "-q", "-b", "feature"]);
  run(dir, ["mv", "docs/readme.md", "docs/guide.md"]);
  run(dir, ["commit", "-qm", "rename"]);
  const head = run(dir, ["rev-parse", "HEAD"]);
  run(dir, ["checkout", "-q", main]);

  assert.deepEqual(incomingPaths(dir, base, head), ["docs/guide.md", "docs/readme.md"]);

  const plan = inspectMerge(dir, { branch: "feature", contract });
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
  assert.equal(
    mergeHistoryPath(root, { id: "run-1" }),
    path.join(root, ".ratchet", "runs", "run-1", "merges.jsonl"),
  );
  assert.equal(mergeHistoryPath(root, null), path.join(root, ".ratchet", "merges.jsonl"));
  assert.equal(
    mergeHistoryPath(root, { id: "../../escape" }),
    path.join(root, ".ratchet", "merges.jsonl"),
  );
});

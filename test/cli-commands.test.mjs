import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";

import { ROOT } from "./helpers.mjs";

const BIN = path.join(ROOT, "bin", "ratchet.mjs");
const DAY = 86_400_000;

function git(dir, args) {
  const result = spawnSync(
    "git",
    ["-c", "user.email=test@example.com", "-c", "user.name=test", "-c", "commit.gpgsign=false", ...args],
    { cwd: dir, encoding: "utf8" },
  );
  assert.equal(result.status, 0, `git ${args.join(" ")} failed: ${result.stderr || result.stdout}`);
  return String(result.stdout || "").trim();
}

function repo(t, prefix = "ratchet-cli-commands-") {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  git(dir, ["init", "-q"]);
  fs.writeFileSync(path.join(dir, "README.md"), "base\n");
  fs.writeFileSync(path.join(dir, "package.json"), JSON.stringify({ name: "cli-commands", private: true }));
  git(dir, ["add", "-A"]);
  git(dir, ["commit", "-qm", "base"]);
  return dir;
}

function ratchet(dir, args, options = {}) {
  return spawnSync(process.execPath, [BIN, ...args], { cwd: dir, encoding: "utf8", ...options });
}

function init(dir) {
  const result = ratchet(dir, ["init"]);
  assert.equal(result.status, 0, result.stderr);
}

function branchOf(dir) {
  return git(dir, ["symbolic-ref", "--short", "HEAD"]);
}

/** Commit files on a new branch and leave that branch checked out. */
function commitOnBranch(dir, branch, files) {
  git(dir, ["checkout", "-q", "-b", branch]);
  for (const [file, text] of Object.entries(files)) {
    const target = path.join(dir, file);
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.writeFileSync(target, text);
  }
  git(dir, ["add", "-A"]);
  git(dir, ["commit", "-qm", `on ${branch}`]);
  return git(dir, ["rev-parse", "HEAD"]);
}

function runIdOf(stdout) {
  const match = /^run:\s+(\S+)/m.exec(stdout);
  assert.ok(match, `no run id in output:\n${stdout}`);
  return match[1];
}

function coderContract(dir, extra = []) {
  const result = ratchet(dir, [
    "task",
    "start",
    "--role",
    "coder",
    "--goal",
    "merge the feature",
    "--scope",
    "src/**",
    "--verify",
    "node --version",
    ...extra,
  ]);
  assert.equal(result.status, 0, result.stderr);
  return runIdOf(result.stdout);
}

/** A finished run directory written directly, for retention and review input. */
function historyRun(dir, id, options = {}) {
  const { daysAgo = 0, verdict = "done", events = 0, eventPad = 0 } = options;
  const runDirectory = path.join(dir, ".ratchet", "runs", id);
  fs.mkdirSync(runDirectory, { recursive: true });
  const at = new Date(Date.now() - daysAgo * DAY).toISOString();
  fs.writeFileSync(
    path.join(runDirectory, "contract.json"),
    JSON.stringify({ version: 1, id, goal: `goal ${id}`, role: "coder", createdAt: at, scope: ["**"], verify: [] }),
  );
  fs.writeFileSync(
    path.join(runDirectory, "result.json"),
    JSON.stringify({ version: 1, id, verdict, finishedAt: at }),
  );
  if (events) {
    const line = JSON.stringify({ at, decision: "allow", command: `probe-${"x".repeat(eventPad)}` });
    fs.writeFileSync(path.join(runDirectory, "events.jsonl"), `${line}\n`.repeat(events));
  }
  return runDirectory;
}

function slashes(text) {
  return String(text).replaceAll("\\", "/");
}

test("merge --dry-run: prints the plan, changes no HEAD, and writes no record", (t) => {
  const dir = repo(t);
  init(dir);
  git(dir, ["add", ".ratchet"]);
  git(dir, ["commit", "-qm", "ratchet state"]);
  const main = branchOf(dir);
  const base = git(dir, ["rev-parse", "HEAD"]);
  const feature = commitOnBranch(dir, "feature", { "src/a.txt": "a\n" });
  git(dir, ["checkout", "-q", main]);
  const runId = coderContract(dir);

  const result = ratchet(dir, ["merge", "--branch", "feature", "--dry-run"]);
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /MERGE {2}feature ->/);
  assert.match(result.stdout, /src\/a\.txt/);
  assert.match(result.stdout, /dry run: HEAD is unchanged/);
  assert.equal(git(dir, ["rev-parse", "HEAD"]), base);
  assert.equal(git(dir, ["rev-parse", "feature"]), feature);
  assert.equal(fs.existsSync(path.join(dir, ".ratchet", "runs", runId, "merge.json")), false);

  const asJson = ratchet(dir, ["merge", "--branch", "feature", "--dry-run", "--json"]);
  assert.equal(asJson.status, 0, asJson.stderr);
  const plan = JSON.parse(asJson.stdout);
  assert.equal(plan.ok, true);
  assert.equal(plan.dryRun, true);
  assert.equal(plan.branch, "feature");
  assert.equal(plan.onto, main);
  assert.deepEqual(plan.paths, ["src/a.txt"]);
  assert.match(slashes(plan.recordPath), new RegExp(`${runId}/merge\\.json$`));
  assert.equal(git(dir, ["rev-parse", "HEAD"]), base);
});

test("merge: a refusal prints every problem and leaves HEAD alone", (t) => {
  const dir = repo(t);
  init(dir);
  git(dir, ["add", ".ratchet"]);
  git(dir, ["commit", "-qm", "ratchet state"]);
  const main = branchOf(dir);
  const base = git(dir, ["rev-parse", "HEAD"]);
  commitOnBranch(dir, "feature", { "src/a.txt": "a\n", "docs/note.md": "note\n" });
  git(dir, ["checkout", "-q", main]);
  coderContract(dir);

  const result = ratchet(dir, [
    "merge",
    "--branch",
    "feature",
    "--review-by",
    "Ada",
    "--verdict",
    "changes-requested",
    "--dry-run",
  ]);
  assert.equal(result.status, 1);
  assert.match(result.stderr, /REFUSED: cannot merge "feature"/);
  assert.match(result.stderr, /outside the contract scope/);
  assert.match(result.stderr, /docs\/note\.md/);
  assert.match(result.stderr, /does not allow a merge/);
  assert.match(result.stderr, /Nothing was merged/);
  assert.equal(git(dir, ["rev-parse", "HEAD"]), base);
});

test("merge: a clean branch fast-forwards and writes the provenance record", (t) => {
  const dir = repo(t);
  init(dir);
  git(dir, ["add", ".ratchet"]);
  git(dir, ["commit", "-qm", "ratchet state"]);
  const main = branchOf(dir);
  const base = git(dir, ["rev-parse", "HEAD"]);
  const feature = commitOnBranch(dir, "feature", { "src/a.txt": "a\n" });
  git(dir, ["checkout", "-q", main]);
  const runId = coderContract(dir);

  const result = ratchet(dir, ["merge", "--branch", "feature", "--review-by", "Ada", "--verdict", "approved"]);
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /merged: {2}HEAD is now/);
  assert.equal(git(dir, ["rev-parse", "HEAD"]), feature);

  const recordFile = path.join(dir, ".ratchet", "runs", runId, "merge.json");
  assert.equal(fs.existsSync(recordFile), true);
  const record = JSON.parse(fs.readFileSync(recordFile, "utf8"));
  assert.equal(record.version, 1);
  assert.equal(record.branch, "feature");
  assert.equal(record.onto, main);
  assert.equal(record.from, base);
  assert.equal(record.to, feature);
  assert.equal(record.contract, runId);
  assert.deepEqual(record.paths, ["src/a.txt"]);
  assert.equal(record.review.by, "Ada");
  assert.equal(record.review.verdict, "approved");
});

test("review: records a pass, refuses a silent second look, and --overwrite records a fail", (t) => {
  const dir = repo(t);
  init(dir);
  const work = ratchet(dir, [
    "task",
    "start",
    "--session",
    "work-session",
    "--role",
    "coder",
    "--goal",
    "wire the parser",
    "--scope",
    "src/**",
    "--verify",
    "node --version",
  ]);
  assert.equal(work.status, 0, work.stderr);
  const workId = runIdOf(work.stdout);
  const reviewer = ratchet(dir, [
    "task",
    "start",
    "--session",
    "review-session",
    "--role",
    "reviewer",
    "--goal",
    "review the parser",
    "--scope",
    "src/**",
  ]);
  assert.equal(reviewer.status, 0, reviewer.stderr);
  const reviewerId = runIdOf(reviewer.stdout);

  const pass = ratchet(dir, [
    "review",
    "--work",
    workId,
    "--reviewer",
    reviewerId,
    "--verdict",
    "pass",
    "--reason",
    "read every changed file",
  ]);
  assert.equal(pass.status, 0, pass.stderr);
  assert.match(pass.stdout, /verdict: {2}pass/);
  const recordFile = path.join(dir, ".ratchet", "runs", reviewerId, "review.json");
  const record = JSON.parse(fs.readFileSync(recordFile, "utf8"));
  assert.equal(record.version, 1);
  assert.equal(record.verdict, "pass");
  assert.equal(record.reason, "read every changed file");
  assert.equal(record.work.run, workId);
  assert.equal(record.reviewer.run, reviewerId);
  assert.equal(record.reviewer.session, "review-session");
  assert.equal(record.head, git(dir, ["rev-parse", "HEAD"]));

  const again = ratchet(dir, [
    "review",
    "--work",
    workId,
    "--reviewer",
    reviewerId,
    "--verdict",
    "pass",
    "--reason",
    "same verdict again",
  ]);
  assert.equal(again.status, 1);
  assert.match(again.stderr, /REFUSED: cannot record the review/);
  assert.match(again.stderr, /already recorded/);
  assert.match(again.stderr, /overwrite/);

  const overwritten = ratchet(dir, [
    "review",
    "--work",
    workId,
    "--reviewer",
    reviewerId,
    "--verdict",
    "fail",
    "--reason",
    "the parser drops unicode",
    "--overwrite",
  ]);
  assert.equal(overwritten.status, 0, overwritten.stderr);
  const replaced = JSON.parse(fs.readFileSync(recordFile, "utf8"));
  assert.equal(replaced.verdict, "fail");
  assert.equal(replaced.reason, "the parser drops unicode");
});

test("review: a refusal prints every problem, and a fail verdict is a valid record", (t) => {
  const dir = repo(t);
  init(dir);
  const work = ratchet(dir, [
    "task",
    "start",
    "--session",
    "work-session",
    "--role",
    "coder",
    "--goal",
    "wire the parser",
    "--scope",
    "src/**",
    "--verify",
    "node --version",
  ]);
  assert.equal(work.status, 0, work.stderr);
  const workId = runIdOf(work.stdout);

  const selfReview = ratchet(dir, [
    "review",
    "--work",
    workId,
    "--reviewer",
    workId,
    "--verdict",
    "pass",
    "--reason",
    "looks fine",
  ]);
  assert.equal(selfReview.status, 1);
  assert.match(selfReview.stderr, /is the work run/);
  assert.match(selfReview.stderr, /not a read-only contract/);
  assert.match(selfReview.stderr, /also bound to work run/);
  assert.equal(fs.existsSync(path.join(dir, ".ratchet", "runs", workId, "review.json")), false);

  const reviewer = ratchet(dir, [
    "task",
    "start",
    "--session",
    "review-session",
    "--role",
    "reviewer",
    "--goal",
    "review the parser",
    "--scope",
    "src/**",
  ]);
  assert.equal(reviewer.status, 0, reviewer.stderr);
  const reviewerId = runIdOf(reviewer.stdout);
  const fail = ratchet(dir, [
    "review",
    "--work",
    workId,
    "--reviewer",
    reviewerId,
    "--verdict",
    "fail",
    "--reason",
    "the parser drops unicode",
    "--json",
  ]);
  assert.equal(fail.status, 0, fail.stderr);
  const payload = JSON.parse(fail.stdout);
  assert.equal(payload.ok, true);
  assert.equal(payload.record.verdict, "fail");
});

test("history: plans by default, and --apply removes aged runs and compacts event logs", (t) => {
  const dir = repo(t);
  init(dir);
  const removed = historyRun(dir, "old-a", { daysAgo: 40 });
  const compacted = historyRun(dir, "old-b", { daysAgo: 5, events: 600, eventPad: 1000 });
  const latest = historyRun(dir, "latest-done", { daysAgo: 1 });

  const bare = ratchet(dir, ["history", "--max-age-days"]);
  assert.equal(bare.status, 1);
  assert.match(bare.stderr, /--max-age-days must be a whole number/);

  const dry = ratchet(dir, ["history", "--max-age-days", "7", "--max-bytes", "1024"]);
  assert.equal(dry.status, 0, dry.stderr);
  assert.match(dry.stdout, /plan: {5}1 remove, 1 compact/);
  assert.match(dry.stdout, /old-a/);
  assert.match(dry.stdout, /old-b/);
  assert.match(dry.stdout, /protected: 1 run/);
  assert.match(dry.stdout, /dry run: nothing changed/);
  assert.equal(fs.existsSync(removed), true);
  assert.equal(fs.existsSync(path.join(compacted, "events.jsonl")), true);

  const asJson = ratchet(dir, ["history", "--max-age-days", "7", "--max-bytes", "1024", "--json"]);
  assert.equal(asJson.status, 0, asJson.stderr);
  const plan = JSON.parse(asJson.stdout);
  assert.equal(plan.dryRun, true);
  assert.equal(plan.applied, false);
  assert.equal(plan.actions.length, 2);
  assert.equal(plan.policy.maxAgeDays, 7);
  assert.equal(plan.policy.maxBytes, 1024);
  assert.equal(plan.policy.keepDone, 1);

  const applied = ratchet(dir, ["history", "--max-age-days", "7", "--max-bytes", "1024", "--apply"]);
  assert.equal(applied.status, 0, applied.stderr);
  assert.match(applied.stdout, /outcomes:/);
  assert.match(applied.stdout, /applied/);
  assert.equal(fs.existsSync(removed), false);
  assert.equal(fs.existsSync(path.join(compacted, "events.jsonl")), false);
  assert.equal(fs.existsSync(path.join(compacted, "compact.json")), true);
  assert.equal(fs.existsSync(latest), true);

  const history = JSON.parse(fs.readFileSync(path.join(dir, ".ratchet", "history.json"), "utf8"));
  assert.equal(history.entries.length, 2);
  assert.deepEqual(
    history.entries.map((entry) => entry.action).sort(),
    ["compact", "remove"],
  );
  assert.match(fs.readFileSync(path.join(dir, ".ratchet", ".gitignore"), "utf8"), /history\.json/);
});

test("update: --dry-run writes nothing, the default replaces stale copies, and --force wins a foreign file", (t) => {
  const dir = repo(t);
  init(dir);
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "ratchet-cli-home-"));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const env = {
    ...process.env,
    HOME: home,
    USERPROFILE: home,
    APPDATA: path.join(home, "AppData", "Roaming"),
    CLAUDE_CONFIG_DIR: path.join(home, ".claude"),
    CODEX_HOME: path.join(home, ".codex"),
  };

  const stale = path.join(dir, ".opencode", "plugins", "ratchet.js");
  fs.mkdirSync(path.dirname(stale), { recursive: true });
  fs.writeFileSync(stale, "// ratchet stale copy\n");

  const dry = ratchet(dir, ["update", "--dry-run"], { env });
  assert.equal(dry.status, 0, dry.stderr);
  assert.match(slashes(dry.stdout), /\.opencode\/plugins\/ratchet\.js/);
  assert.match(dry.stdout, /dry run: nothing written/);
  assert.equal(fs.readFileSync(stale, "utf8"), "// ratchet stale copy\n");

  const asJson = ratchet(dir, ["update", "--dry-run", "--json"], { env });
  assert.equal(asJson.status, 0, asJson.stderr);
  const plan = JSON.parse(asJson.stdout);
  assert.equal(plan.dryRun, true);
  assert.equal(plan.plan.length, 1);
  assert.equal(plan.plan[0].name, "opencode");
  assert.equal(plan.plan[0].scope, "project");

  const real = ratchet(dir, ["update"], { env });
  assert.equal(real.status, 0, real.stderr);
  assert.match(real.stdout, /updated/);
  assert.match(real.stdout, /restart/i);
  const written = fs.readFileSync(stale, "utf8");
  assert.doesNotMatch(written, /stale copy/);
  assert.match(written, /ratchet/i);

  const foreign = path.join(dir, ".pi", "extensions", "ratchet.ts");
  fs.mkdirSync(path.dirname(foreign), { recursive: true });
  fs.writeFileSync(foreign, "// a hand-written file\n");
  const skipped = ratchet(dir, ["update"], { env });
  assert.equal(skipped.status, 0, skipped.stderr);
  assert.match(skipped.stdout, /skipped/);
  assert.equal(fs.readFileSync(foreign, "utf8"), "// a hand-written file\n");

  const forced = ratchet(dir, ["update", "--force"], { env });
  assert.equal(forced.status, 0, forced.stderr);
  assert.match(forced.stdout, /updated/);
  assert.doesNotMatch(fs.readFileSync(foreign, "utf8"), /hand-written/);
});

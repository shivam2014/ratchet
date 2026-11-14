import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";

const BIN = path.join(import.meta.dirname, "..", "bin", "ratchet.mjs");

function repo(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ratchet-escalate-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  spawnSync("git", ["init", "-q"], { cwd: dir });
  fs.writeFileSync(path.join(dir, "package.json"), JSON.stringify({ name: "escalate", private: true }));
  spawnSync("git", ["add", "-A"], { cwd: dir });
  spawnSync(
    "git",
    ["-c", "user.email=test@example.com", "-c", "user.name=test", "-c", "commit.gpgsign=false", "commit", "-qm", "base"],
    { cwd: dir },
  );
  return dir;
}

function ratchet(cwd, args) {
  return spawnSync(process.execPath, [BIN, ...args], { cwd, encoding: "utf8" });
}

function guardWrite(cwd, p) {
  return spawnSync(process.execPath, [BIN, "guard"], {
    cwd,
    encoding: "utf8",
    input: JSON.stringify({
      harness: "test",
      session_id: "escalate-session",
      tool: "write",
      input: { path: p },
      cwd,
    }),
  });
}

function start(dir, extra = []) {
  return ratchet(dir, [
    "task", "start",
    "--role", "coder",
    "--goal", "budget",
    "--scope", "src/**",
    "--verify", "node --version",
    ...extra,
  ]);
}

test("escalate: raises a live budget on the record and unblocks the write", (t) => {
  const dir = repo(t);
  assert.equal(ratchet(dir, ["init"]).status, 0);
  assert.equal(start(dir, ["--max-files", "2", "--max-writes", "1"]).status, 0);

  const first = guardWrite(dir, path.join(dir, "src", "a.js"));
  assert.equal(first.status, 0, first.stderr);
  fs.mkdirSync(path.join(dir, "src"));
  fs.writeFileSync(path.join(dir, "src", "a.js"), "a\n");

  const second = guardWrite(dir, path.join(dir, "src", "b.js"));
  assert.equal(second.status, 2);
  assert.match(second.stderr, /Write budget exceeded/);

  const escalated = ratchet(dir, [
    "task", "escalate",
    "--max-writes", "5",
    "--reason", "two more files than planned",
  ]);
  assert.equal(escalated.status, 0, escalated.stderr);
  assert.match(escalated.stdout, /ESCALATED/);
  assert.match(escalated.stdout, /writes 1 -> 5/);

  const retry = guardWrite(dir, path.join(dir, "src", "b.js"));
  assert.equal(retry.status, 0, retry.stderr);
  fs.writeFileSync(path.join(dir, "src", "b.js"), "b\n");

  const status = ratchet(dir, ["task", "status"]);
  assert.match(status.stdout, /\(escalated 1x\)/);

  const id = fs.readFileSync(path.join(dir, ".ratchet", "current"), "utf8").trim();
  assert.equal(ratchet(dir, ["check"]).status, 0);
  const done = ratchet(dir, ["done"]);
  assert.equal(done.status, 0, done.stderr);
  assert.match(done.stdout, /budgets amended: two more files than planned/);

  const result = JSON.parse(fs.readFileSync(path.join(dir, ".ratchet", "runs", id, "result.json"), "utf8"));
  assert.equal(result.budgetAmendments.length, 1);
  assert.equal(result.budgetAmendments[0].from.maxWrites, 1);
  assert.equal(result.budgetAmendments[0].to.maxWrites, 5);
});

test("escalate: needs a reason, at least one flag, and only raises", (t) => {
  const dir = repo(t);
  assert.equal(ratchet(dir, ["init"]).status, 0);
  assert.equal(start(dir).status, 0);

  const noReason = ratchet(dir, ["task", "escalate", "--max-writes", "9"]);
  assert.equal(noReason.status, 1);
  assert.match(noReason.stderr, /needs --reason/);

  const noFlag = ratchet(dir, ["task", "escalate", "--reason", "more"]);
  assert.equal(noFlag.status, 1);
  assert.match(noFlag.stderr, /needs --max-files N or --max-writes N/);

  const lower = ratchet(dir, ["task", "escalate", "--max-writes", "1", "--reason", "less"]);
  assert.equal(lower.status, 1);
  assert.match(lower.stderr, /only raises a budget/);

  const bad = ratchet(dir, ["task", "escalate", "--max-writes", "0", "--reason", "zero"]);
  assert.equal(bad.status, 1);
  assert.match(bad.stderr, /positive integer/);
});

test("escalate: a worker alias cannot raise the lead's budget", (t) => {
  const dir = repo(t);
  assert.equal(ratchet(dir, ["init"]).status, 0);
  const startLead = ratchet(dir, [
    "task", "start",
    "--session", "lead",
    "--role", "coder",
    "--goal", "budget",
    "--scope", "src/**",
    "--max-writes", "1",
    "--verify", "node --version",
  ]);
  assert.equal(startLead.status, 0, startLead.stderr);
  const run = fs.readFileSync(path.join(dir, ".ratchet", "current"), "utf8").trim();
  assert.equal(ratchet(dir, ["task", "bind", "--session", "worker", "--run", run]).status, 0);

  const denied = ratchet(dir, [
    "task", "escalate", "--session", "worker", "--max-writes", "9", "--reason", "more",
  ]);
  assert.equal(denied.status, 1);
  assert.match(denied.stderr, /worker alias/);
});

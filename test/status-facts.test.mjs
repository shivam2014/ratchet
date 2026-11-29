import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { spawnSync } from "node:child_process";

import { BIN, runNode, tempRepo } from "./helpers.mjs";

const VERIFY = 'node -e "process.exit(0)"';

function ratchet(cwd, args) {
  return runNode([BIN, ...args], { cwd });
}

function start(dir, { goal, session = null, role = "coder", extra = [] }) {
  return ratchet(dir, [
    "task", "start",
    "--role", role,
    "--goal", goal,
    "--scope", "src/**,tests/**",
    "--verify", VERIFY,
    ...(session ? ["--session", session] : []),
    ...extra,
  ]);
}

function current(dir) {
  return fs.readFileSync(path.join(dir, ".ratchet", "current"), "utf8").trim();
}

function guardWrite(dir, target, session) {
  return spawnSync(process.execPath, [BIN, "guard"], {
    cwd: dir,
    encoding: "utf8",
    input: JSON.stringify({
      harness: "test",
      session_id: session,
      tool: "write",
      input: { path: target },
      cwd: dir,
    }),
  });
}

function repo(t) {
  const dir = tempRepo(t, "ratchet-status-facts-", { name: "status-facts", private: true });
  assert.equal(ratchet(dir, ["init"]).status, 0);
  return dir;
}

test("status facts: both views state goal, scope, check, budget, and live ids", (t) => {
  const dir = repo(t);
  const started = start(dir, {
    goal: "ship the status facts",
    session: "status-facts",
    extra: ["--max-files", "5", "--max-writes", "9"],
  });
  assert.equal(started.status, 0, started.stderr);
  const id = current(dir);

  const write = guardWrite(dir, "src/a.ts", "status-facts");
  assert.equal(write.status, 0, write.stderr);

  for (const args of [["status"], ["task", "status"]]) {
    const view = ratchet(dir, args);
    assert.equal(view.status, 0, `${args.join(" ")}\n${view.stderr}`);
    assert.match(view.stdout, /goal:\s+ship the status facts/);
    assert.match(view.stdout, /scope:\s+src\/\*\*, tests\/\*\*/);
    assert.match(view.stdout, /verify:\s+node -e "process\.exit\(0\)"/);
    assert.match(view.stdout, /budgets:\s+1\/5 files, 1\/9 writes/);
    assert.match(view.stdout, /remaining:\s+4 files, 8 writes/);
    assert.match(
      view.stdout,
      new RegExp(`live: 1 contract\\(s\\) in this checkout[\\s\\S]*${id}`),
    );
    assert.match(view.stdout, /stranded: none/);
  }

  assert.equal(ratchet(dir, ["check"]).status, 0);
  for (const args of [["status"], ["task", "status"]]) {
    const view = ratchet(dir, args);
    assert.equal(view.status, 0, view.stderr);
    assert.match(view.stdout, /checks:\s+pass/);
    assert.match(view.stdout, /remaining:\s+4 files, 8 writes/);
  }
});

test("status facts: stranded runs are named by id in both views", (t) => {
  const dir = repo(t);
  assert.equal(start(dir, { goal: "stranded run" }).status, 0);
  const stranded = current(dir);
  fs.rmSync(path.join(dir, ".ratchet", "current"), { force: true });

  assert.equal(start(dir, { goal: "current run" }).status, 0);
  const live = current(dir);

  for (const args of [["status"], ["task", "status"]]) {
    const view = ratchet(dir, args);
    assert.equal(view.status, 0, view.stderr);
    assert.match(view.stdout, new RegExp(`live: 1 contract\\(s\\) in this checkout[\\s\\S]*${live}`));
    assert.match(
      view.stdout,
      new RegExp(`stranded: 1 open run\\(s\\) with no pointer[\\s\\S]*${stranded}[\\s\\S]*stranded run`),
    );
  }
});

test("status facts: the stale-pointer advice is a command that clears it", (t) => {
  const dir = repo(t);
  assert.equal(start(dir, { goal: "finished run", session: "stale-facts" }).status, 0);
  const id = current(dir);
  fs.writeFileSync(path.join(dir, ".ratchet", "runs", id, "result.json"), "{}\n");

  const view = ratchet(dir, ["status"]);
  assert.equal(view.status, 0, view.stderr);
  const advice = view.stdout.match(/clear with: ratchet abandon --run (\S+) --reason "stale pointer"/);
  assert.ok(advice, view.stdout);
  assert.equal(advice[1], id);

  const cleared = ratchet(dir, ["abandon", "--run", advice[1], "--reason", "stale pointer"]);
  assert.equal(cleared.status, 0, cleared.stderr);
  assert.match(cleared.stdout, /CLEARED/);
  assert.match(cleared.stdout, /already closed/);
  assert.equal(fs.existsSync(path.join(dir, ".ratchet", "current")), false);

  const after = ratchet(dir, ["status"]);
  assert.equal(after.status, 0, after.stderr);
  assert.match(after.stdout, /contract: none/);
  assert.doesNotMatch(after.stdout, /stale:/);
});

test("status facts: every live contract is named by id, not just counted", (t) => {
  const dir = repo(t);
  assert.equal(start(dir, { goal: "writer facts", session: "s-writer" }).status, 0);
  const writer = current(dir);
  const readerStart = start(dir, {
    goal: "reader facts",
    session: "s-reader",
    role: "reviewer",
    extra: ["--read-only"],
  });
  assert.equal(readerStart.status, 0, readerStart.stderr);
  const reader = readerStart.stdout.match(/^run:\s+(\S+)$/m)?.[1];
  assert.ok(reader);

  const task = ratchet(dir, ["task", "status", "--session", "s-writer"]);
  assert.equal(task.status, 0, task.stderr);
  assert.match(task.stdout, /live: 2 contract\(s\) in this checkout/);
  assert.match(task.stdout, new RegExp(writer));
  assert.match(task.stdout, new RegExp(reader));

  const status = ratchet(dir, ["status"]);
  assert.equal(status.status, 0, status.stderr);
  assert.match(status.stdout, /live: 2 contract\(s\) in this checkout/);
  assert.match(status.stdout, new RegExp(writer));
  assert.match(status.stdout, new RegExp(reader));
});

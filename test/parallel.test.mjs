import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawn, spawnSync } from "node:child_process";

const BIN = path.join(import.meta.dirname, "..", "bin", "ratchet.mjs");

function repo(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ratchet-parallel-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  spawnSync("git", ["init", "-q"], { cwd: dir });
  fs.writeFileSync(path.join(dir, "package.json"), JSON.stringify({ name: "parallel", private: true }));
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

function bind(cwd, run, session) {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, [BIN, "task", "bind", "--session", session, "--run", run], { cwd });
    let stderr = "";
    child.stderr.on("data", (chunk) => {
      stderr += chunk;
    });
    child.on("close", (status) => resolve({ status, stderr }));
  });
}

function guardWrite(cwd, p, sessionId) {
  return spawnSync(process.execPath, [BIN, "guard"], {
    cwd,
    encoding: "utf8",
    input: JSON.stringify({
      harness: "opencode",
      session_id: sessionId,
      tool: "write",
      input: { path: p },
      cwd,
    }),
  });
}

test("parallel: five delegates bind at once without losing an alias", async (t) => {
  const dir = repo(t);
  assert.equal(ratchet(dir, ["init"]).status, 0);
  const start = ratchet(dir, [
    "task", "start",
    "--session", "lead",
    "--role", "coder",
    "--goal", "parallel delegates",
    "--scope", "src/**",
    "--verify", "node --version",
  ]);
  assert.equal(start.status, 0, start.stderr);
  const run = fs.readFileSync(path.join(dir, ".ratchet", "current"), "utf8").trim();

  const sessions = ["c1", "c2", "c3", "c4", "c5"];
  const results = await Promise.all(sessions.map((session) => bind(dir, run, session)));
  for (const result of results) assert.equal(result.status, 0, result.stderr);

  const contract = JSON.parse(fs.readFileSync(path.join(dir, ".ratchet", "runs", run, "contract.json"), "utf8"));
  assert.deepEqual([...contract.aliases].sort(), sessions);

  // Every bound delegate inherits the lead's scope.
  const allowed = guardWrite(dir, path.join(dir, "src", "a.js"), "c3");
  assert.equal(allowed.status, 0, allowed.stderr);
});

test("parallel: an unbound delegate is told exactly how to join", (t) => {
  const dir = repo(t);
  assert.equal(ratchet(dir, ["init"]).status, 0);
  const start = ratchet(dir, [
    "task", "start",
    "--session", "lead",
    "--role", "coder",
    "--goal", "parallel delegates",
    "--scope", "src/**",
    "--verify", "node --version",
  ]);
  assert.equal(start.status, 0, start.stderr);

  const denied = guardWrite(dir, path.join(dir, "src", "a.js"), "c9");
  assert.equal(denied.status, 2);
  assert.match(denied.stderr, /No active task contract for session c9/);
  assert.match(denied.stderr, /ratchet task bind --session c9 --run/);
  assert.match(denied.stderr, /worktree/);
});

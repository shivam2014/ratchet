import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";

const BIN = path.join(import.meta.dirname, "..", "bin", "ratchet.mjs");
const FORCE = 'ratchet task start --force --role coder --goal "replace" --scope "src/**" --verify "node --version"';

function repo(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ratchet-forced-start-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  spawnSync("git", ["init", "-q"], { cwd: dir });
  fs.writeFileSync(path.join(dir, "package.json"), JSON.stringify({ name: "forced", private: true }));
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

function guardForce(cwd, sessionId) {
  return spawnSync(process.execPath, [BIN, "guard"], {
    cwd,
    encoding: "utf8",
    input: JSON.stringify({
      harness: "test",
      session_id: sessionId,
      tool: "bash",
      input: { command: FORCE },
      cwd,
    }),
  });
}

function currentContract(dir) {
  const id = fs.readFileSync(path.join(dir, ".ratchet", "current"), "utf8").trim();
  return { id, contract: JSON.parse(fs.readFileSync(path.join(dir, ".ratchet", "runs", id, "contract.json"), "utf8")) };
}

function startManual(dir) {
  const result = ratchet(dir, [
    "task", "start",
    "--role", "coder",
    "--goal", "manual boundary",
    "--scope", "src/**",
    "--verify", "node --version",
  ]);
  assert.equal(result.status, 0, result.stderr);
  return currentContract(dir);
}

test("forced start: a session denial names the manual contract, root, owner, and abandon", (t) => {
  const dir = repo(t);
  assert.equal(ratchet(dir, ["init"]).status, 0);
  const { id, contract } = startManual(dir);

  const denied = guardForce(dir, "s-other");
  assert.equal(denied.status, 2);
  assert.match(denied.stderr, new RegExp(`--force would abandon contract ${id}`));
  assert.ok(denied.stderr.includes(`root:     ${contract.root}`), denied.stderr);
  assert.match(denied.stderr, /owner:    manual/);
  assert.ok(denied.stderr.includes(`ratchet abandon --run ${id} --reason "..."`), denied.stderr);
  assert.ok(denied.stderr.includes(`ratchet task bind --session s-other --run ${id}`), denied.stderr);

  // The refusal keeps the original contract: the current pointer did not move.
  assert.equal(currentContract(dir).id, id);
});

test("forced start: a session-bound contract is named by its lead", (t) => {
  const dir = repo(t);
  assert.equal(ratchet(dir, ["init"]).status, 0);
  const started = ratchet(dir, [
    "task", "start",
    "--session", "lead",
    "--role", "coder",
    "--goal", "lead boundary",
    "--scope", "src/**",
    "--verify", "node --version",
  ]);
  assert.equal(started.status, 0, started.stderr);
  const { id } = currentContract(dir);

  const denied = guardForce(dir, "s-other");
  assert.equal(denied.status, 2);
  assert.match(denied.stderr, /owner:    lead lead/);
  assert.ok(denied.stderr.includes(`ratchet abandon --run ${id} --reason "..."`));
  assert.ok(denied.stderr.includes(`ratchet task bind --session s-other --run ${id}`));
});

test("forced start: the owner session may force its own contract", (t) => {
  const dir = repo(t);
  assert.equal(ratchet(dir, ["init"]).status, 0);
  const started = ratchet(dir, [
    "task", "start",
    "--session", "s-owner",
    "--role", "coder",
    "--goal", "owned boundary",
    "--scope", "src/**",
    "--verify", "node --version",
  ]);
  assert.equal(started.status, 0, started.stderr);

  const allowed = guardForce(dir, "s-owner");
  assert.equal(allowed.status, 0, allowed.stderr);
  assert.match(allowed.stdout, /"allow":true/);
});

test("forced start: the CLI still replaces a manual contract on the record", (t) => {
  const dir = repo(t);
  assert.equal(ratchet(dir, ["init"]).status, 0);
  const { id } = startManual(dir);

  const forced = ratchet(dir, [
    "task", "start", "--force",
    "--role", "coder",
    "--goal", "pinned successor",
    "--scope", "src/**",
    "--verify", "node --version",
  ]);
  assert.equal(forced.status, 0, forced.stderr);
  assert.match(forced.stdout, new RegExp(`superseded: ${id}`));

  const old = JSON.parse(fs.readFileSync(path.join(dir, ".ratchet", "runs", id, "result.json"), "utf8"));
  assert.equal(old.verdict, "abandoned");
  assert.notEqual(currentContract(dir).id, id);
});

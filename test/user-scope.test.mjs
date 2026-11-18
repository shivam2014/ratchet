import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";

const BIN = path.join(import.meta.dirname, "..", "bin", "ratchet.mjs");

function userHome(t) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "ratchet-user-home-"));
  t.after(() => fs.rmSync(home, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }));
  return home;
}

function envFor(home) {
  return { ...process.env, HOME: home, USERPROFILE: home };
}

function ratchet(home, args) {
  return spawnSync(process.execPath, [BIN, ...args], {
    cwd: home,
    env: envFor(home),
    encoding: "utf8",
  });
}

function hookAt(cwd, writePath) {
  return spawnSync(process.execPath, [BIN, "hook"], {
    cwd,
    env: { ...process.env, HOME: cwd, USERPROFILE: cwd },
    encoding: "utf8",
    input: JSON.stringify({
      type: "tool.before",
      harness: "test",
      session_id: "user-scope",
      tool: "write",
      input: { path: writePath },
      cwd,
    }),
  });
}

function hook(home, writePath) {
  return hookAt(home, writePath);
}

test("user scope: a home contract fences its own scope, not the whole home", (t) => {
  const home = userHome(t);
  const started = ratchet(home, [
    "task", "start", "--user",
    "--role", "coder",
    "--goal", "install user tools",
    "--scope", "~/bin/**",
    "--verify", "node --version",
  ]);
  assert.equal(started.status, 0, started.stderr);
  assert.equal(fs.existsSync(path.join(home, ".ratchet", "config.json")), true);

  const id = fs.readFileSync(path.join(home, ".ratchet", "current"), "utf8").trim();
  const contract = JSON.parse(fs.readFileSync(path.join(home, ".ratchet", "runs", id, "contract.json"), "utf8"));
  assert.deepEqual(contract.scope, ["bin/**"]);
  assert.equal(contract.userRoot, true);

  const inside = hook(home, path.join(home, "bin", "atlas-mmd"));
  assert.equal(inside.status, 0, inside.stderr);
  const insideDecision = JSON.parse(inside.stdout);
  assert.equal(insideDecision.allow, true);
  assert.equal(insideDecision.runId, id);

  // Outside the task's fence is another task's business, not a denial.
  const outside = hook(home, path.join(home, "elsewhere.txt"));
  assert.equal(outside.status, 0, outside.stderr);
  const outsideDecision = JSON.parse(outside.stdout);
  assert.equal(outsideDecision.allow, true);
  assert.equal(outsideDecision.runId, null);
  assert.match(outsideDecision.reason, /outside this user contract's scope/);
});

test("user scope: a non-user contract cannot write outside its repo", (t) => {
  const home = userHome(t);
  const repo = path.join(home, "repo");
  fs.mkdirSync(repo);
  spawnSync("git", ["init", "-q"], { cwd: repo });
  fs.writeFileSync(path.join(repo, "package.json"), JSON.stringify({ name: "repo", private: true }));
  spawnSync("git", ["add", "-A"], { cwd: repo });
  spawnSync(
    "git",
    ["-c", "user.email=test@example.com", "-c", "user.name=test", "-c", "commit.gpgsign=false", "commit", "-qm", "base"],
    { cwd: repo },
  );
  assert.equal(ratchet(repo, ["init"]).status, 0);
  const started = ratchet(repo, [
    "task", "start",
    "--role", "coder",
    "--goal", "repo only",
    "--scope", "**",
    "--verify", "node --version",
  ]);
  assert.equal(started.status, 0, started.stderr);

  const outside = hookAt(repo, path.join(os.homedir(), `.ratchet-user-outside-${process.pid}.txt`));
  assert.equal(outside.status, 2);
  assert.match(outside.stderr, /outside scope/);
});

test("research: task start --role researcher is read-only and needs no verify", (t) => {
  const home = userHome(t);
  const repo = path.join(home, "research-repo");
  fs.mkdirSync(repo);
  spawnSync("git", ["init", "-q"], { cwd: repo });
  fs.writeFileSync(path.join(repo, "package.json"), JSON.stringify({ name: "research", private: true }));
  spawnSync("git", ["add", "-A"], { cwd: repo });
  spawnSync(
    "git",
    ["-c", "user.email=test@example.com", "-c", "user.name=test", "-c", "commit.gpgsign=false", "commit", "-qm", "base"],
    { cwd: repo },
  );
  assert.equal(ratchet(repo, ["init"]).status, 0);
  const started = ratchet(repo, [
    "task", "start",
    "--role", "researcher",
    "--goal", "read a screen",
  ]);
  assert.equal(started.status, 0, started.stderr);
  const id = fs.readFileSync(path.join(repo, ".ratchet", "current"), "utf8").trim();
  const contract = JSON.parse(fs.readFileSync(path.join(repo, ".ratchet", "runs", id, "contract.json"), "utf8"));
  assert.equal(contract.readOnly, true);
  assert.deepEqual(contract.scope, []);
  assert.deepEqual(contract.verify, []);

  const done = ratchet(repo, ["done"]);
  assert.equal(done.status, 0, done.stderr);
  const result = JSON.parse(fs.readFileSync(path.join(repo, ".ratchet", "runs", id, "result.json"), "utf8"));
  assert.equal(result.verdict, "done");
  assert.equal(fs.existsSync(path.join(repo, ".ratchet", "current")), false);
});

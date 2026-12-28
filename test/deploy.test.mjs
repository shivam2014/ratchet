import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { classifyBash } from "../lib/classify.mjs";

const BIN = path.join(import.meta.dirname, "..", "bin", "ratchet.mjs");

function repo(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ratchet-deploy-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  spawnSync("git", ["init", "-q"], { cwd: dir });
  fs.writeFileSync(path.join(dir, "package.json"), JSON.stringify({ name: "deploy", private: true }, null, 2));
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

function event(tool, input, cwd, sessionId = "deploy-session") {
  return JSON.stringify({ harness: "test", session_id: sessionId, tool, input, cwd });
}

function push(dir) {
  return spawnSync(process.execPath, [BIN, "guard"], {
    cwd: dir,
    encoding: "utf8",
    input: event("bash", { command: "git push origin main" }, dir),
  });
}

function git(dir, args) {
  return spawnSync(
    "git",
    ["-c", "user.email=test@example.com", "-c", "user.name=test", "-c", "commit.gpgsign=false", ...args],
    { cwd: dir, encoding: "utf8" },
  );
}

test("deploy: git push is a deploy, not a file write", () => {
  const parsed = classifyBash("git push origin main");
  assert.equal(parsed.deploy, true);
  assert.equal(parsed.write, false);
  assert.deepEqual(parsed.paths, []);
});

test("deploy: force variants still need the force-push approval", (t) => {
  const dir = repo(t);
  assert.equal(ratchet(dir, ["init"]).status, 0);
  assert.equal(
    ratchet(dir, ["task", "start", "--role", "deploy", "--goal", "ship", "--verify", "node --version"]).status,
    0,
  );
  for (const command of [
    "git push --force-with-lease origin main",
    "git push --force-if-includes origin main",
    "git push origin +main",
  ]) {
    const denied = spawnSync(process.execPath, [BIN, "guard"], {
      cwd: dir,
      encoding: "utf8",
      input: event("bash", { command }, dir),
    });
    assert.equal(denied.status, 2, command);
    assert.match(denied.stderr, /force push/, command);
  }
});

test("deploy: a push with no contract names the deploy role", (t) => {
  const dir = repo(t);
  assert.equal(ratchet(dir, ["init"]).status, 0);
  const denied = push(dir);
  assert.equal(denied.status, 2);
  assert.match(denied.stderr, /deploy operation/);
  assert.match(denied.stderr, /--role deploy/);
});

test("deploy: a deploy contract pushes a clean tree and cannot write files", (t) => {
  const dir = repo(t);
  assert.equal(ratchet(dir, ["init"]).status, 0);
  const start = ratchet(dir, [
    "task", "start",
    "--role", "deploy",
    "--goal", "ship main",
    "--verify", "node --version",
  ]);
  assert.equal(start.status, 0, start.stderr);
  assert.match(start.stdout, /deploy:  git push allowed/);

  assert.equal(push(dir).status, 0);

  const write = spawnSync(process.execPath, [BIN, "guard"], {
    cwd: dir,
    encoding: "utf8",
    input: event("write", { path: path.join(dir, "src", "a.js") }, dir),
  });
  assert.equal(write.status, 2);
  assert.match(write.stderr, /no write scope/);
});

test("deploy: a dirty tree refuses the push", (t) => {
  const dir = repo(t);
  assert.equal(ratchet(dir, ["init"]).status, 0);
  assert.equal(
    ratchet(dir, ["task", "start", "--role", "deploy", "--goal", "ship", "--verify", "node --version"]).status,
    0,
  );
  fs.writeFileSync(path.join(dir, "package.json"), JSON.stringify({ name: "dirty" }));
  const denied = push(dir);
  assert.equal(denied.status, 2);
  assert.match(denied.stderr, /tracked path\(s\) are modified/);
});

test("deploy: a coder contract pushes only after a passing check", (t) => {
  const dir = repo(t);
  assert.equal(ratchet(dir, ["init"]).status, 0);
  const start = ratchet(dir, [
    "task", "start",
    "--role", "coder",
    "--goal", "change",
    "--scope", "src/**",
    "--verify", "node --version",
  ]);
  assert.equal(start.status, 0, start.stderr);

  const noChecks = push(dir);
  assert.equal(noChecks.status, 2);
  assert.match(noChecks.stderr, /no check evidence/);

  assert.equal(ratchet(dir, ["check"]).status, 0);
  assert.equal(push(dir).status, 0);
});

test("deploy: a coder contract refuses a push with uncommitted changes", (t) => {
  const dir = repo(t);
  assert.equal(ratchet(dir, ["init"]).status, 0);
  assert.equal(
    ratchet(dir, [
      "task", "start",
      "--role", "coder",
      "--goal", "change",
      "--scope", "src/**",
      "--verify", "node --version",
    ]).status,
    0,
  );
  assert.equal(ratchet(dir, ["check"]).status, 0);
  fs.writeFileSync(path.join(dir, "package.json"), JSON.stringify({ name: "dirty" }));

  const denied = push(dir);
  assert.equal(denied.status, 2);
  assert.match(denied.stderr, /tracked path\(s\) are modified/);
  assert.match(denied.stderr, /ratchet check/);
});

test("deploy: a coder push refuses a check that predates HEAD", (t) => {
  const dir = repo(t);
  assert.equal(ratchet(dir, ["init"]).status, 0);
  assert.equal(
    ratchet(dir, [
      "task", "start",
      "--role", "coder",
      "--goal", "change",
      "--scope", "src/**",
      "--verify", "node --version",
    ]).status,
    0,
  );
  assert.equal(ratchet(dir, ["check"]).status, 0);

  fs.mkdirSync(path.join(dir, "src"));
  fs.writeFileSync(path.join(dir, "src", "a.js"), "export const a = 1\n");
  git(dir, ["add", "-A"]);
  git(dir, ["commit", "-qm", "change"]);

  const stale = push(dir);
  assert.equal(stale.status, 2);
  assert.match(stale.stderr, /last check ran on/);
  assert.match(stale.stderr, /never checked|ratchet check/);

  assert.equal(ratchet(dir, ["check"]).status, 0);
  assert.equal(push(dir).status, 0);
});

test("deploy: a coder contract refuses a push with out-of-scope changes", (t) => {
  const dir = repo(t);
  assert.equal(ratchet(dir, ["init"]).status, 0);
  assert.equal(
    ratchet(dir, [
      "task", "start",
      "--role", "coder",
      "--goal", "change",
      "--scope", "src/**",
      "--verify", "node --version",
    ]).status,
    0,
  );
  assert.equal(ratchet(dir, ["check"]).status, 0);
  fs.writeFileSync(path.join(dir, "README.md"), "outside\n");

  const denied = push(dir);
  assert.equal(denied.status, 2);
  assert.match(denied.stderr, /outside scope/);
  assert.match(denied.stderr, /README\.md/);
});

test("deploy: done after a fast-forward of a covered branch needs no exception", (t) => {
  const dir = repo(t);
  assert.equal(ratchet(dir, ["init"]).status, 0);
  git(dir, ["add", ".ratchet"]);
  git(dir, ["commit", "-qm", "ratchet config"]);
  const base = spawnSync("git", ["rev-parse", "--abbrev-ref", "HEAD"], { cwd: dir, encoding: "utf8" }).stdout.trim();

  // A branch committed and checked under its own closed contract.
  git(dir, ["checkout", "-qb", "feature"]);
  fs.writeFileSync(path.join(dir, "feature.txt"), "one\n");
  git(dir, ["add", "feature.txt"]);
  git(dir, ["commit", "-qm", "feature work"]);
  const back = git(dir, ["checkout", "-q", base]);
  assert.equal(back.status, 0, back.stderr);

  const start = ratchet(dir, [
    "task", "start", "--role", "deploy", "--goal", "ship the feature", "--verify", "node --version",
  ]);
  assert.equal(start.status, 0, start.stderr);
  git(dir, ["merge", "--ff-only", "feature"]);

  assert.equal(ratchet(dir, ["check"]).status, 0);
  const done = ratchet(dir, ["done"]);
  assert.equal(done.status, 0, done.stderr);
  assert.match(done.stdout, /changed: 1 path\(s\)/);
});

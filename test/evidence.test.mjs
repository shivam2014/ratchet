import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";

const BIN = path.join(import.meta.dirname, "..", "bin", "ratchet.mjs");

function dir(t, prefix) {
  const value = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  t.after(() => fs.rmSync(value, { recursive: true, force: true }));
  return value;
}

function ratchet(cwd, args) {
  return spawnSync(process.execPath, [BIN, ...args], { cwd, encoding: "utf8" });
}

function guardWrite(cwd, p, sessionId = "evidence-session") {
  return spawnSync(process.execPath, [BIN, "guard"], {
    cwd,
    encoding: "utf8",
    input: JSON.stringify({
      harness: "test",
      session_id: sessionId,
      tool: "write",
      input: { path: p },
      cwd,
    }),
  });
}

function start(cwd, scope = "notes/**") {
  return ratchet(cwd, [
    "task", "start",
    "--role", "coder",
    "--goal", "write notes",
    "--scope", scope,
    "--verify", "node --version",
  ]);
}

test("evidence: a non-git root with no observed writes cannot be certified", (t) => {
  const root = dir(t, "ratchet-evidence-home-");
  assert.equal(ratchet(root, ["init"]).status, 0);
  assert.equal(start(root).status, 0);
  assert.equal(ratchet(root, ["check"]).status, 0);

  const done = ratchet(root, ["done"]);
  assert.equal(done.status, 1);
  assert.match(done.stderr, /not a git repository and the guard observed 0 writes/);
  assert.match(done.stderr, /--read-only/);
});

test("evidence: a non-git root certifies observed writes and names them", (t) => {
  const root = dir(t, "ratchet-evidence-home-");
  assert.equal(ratchet(root, ["init"]).status, 0);
  assert.equal(start(root).status, 0);
  fs.mkdirSync(path.join(root, "notes"));
  assert.equal(guardWrite(root, path.join(root, "notes", "a.md")).status, 0);
  fs.writeFileSync(path.join(root, "notes", "a.md"), "a\n");
  assert.equal(ratchet(root, ["check"]).status, 0);

  const done = ratchet(root, ["done"]);
  assert.equal(done.status, 0, done.stderr);
  assert.match(done.stdout, /files: 1  writes: 1/);
  assert.match(done.stdout, /changed: 1 observed path\(s\), all in scope \(no git\)/);
  assert.match(done.stdout, /notes\/a\.md/);
});

test("evidence: git changes with no observed writes are refused with paths", (t) => {
  const root = dir(t, "ratchet-evidence-git-");
  spawnSync("git", ["init", "-q"], { cwd: root });
  fs.writeFileSync(path.join(root, "package.json"), JSON.stringify({ name: "evidence", private: true }));
  spawnSync("git", ["add", "-A"], { cwd: root });
  spawnSync(
    "git",
    ["-c", "user.email=test@example.com", "-c", "user.name=test", "-c", "commit.gpgsign=false", "commit", "-qm", "base"],
    { cwd: root },
  );
  assert.equal(ratchet(root, ["init"]).status, 0);
  assert.equal(start(root, "src/**").status, 0);

  fs.mkdirSync(path.join(root, "src"));
  fs.writeFileSync(path.join(root, "src", "a.js"), "export const a = 1\n");
  assert.equal(ratchet(root, ["check"]).status, 0);

  const done = ratchet(root, ["done"]);
  assert.equal(done.status, 1);
  assert.match(done.stderr, /changed path\(s\) but the guard observed 0 writes/);
  assert.match(done.stderr, /src\/a\.js/);
});

test("evidence: a partially observed change is refused unless accepted", (t) => {
  const root = dir(t, "ratchet-evidence-git-");
  spawnSync("git", ["init", "-q"], { cwd: root });
  fs.writeFileSync(path.join(root, "package.json"), JSON.stringify({ name: "evidence", private: true }));
  spawnSync("git", ["add", "-A"], { cwd: root });
  spawnSync(
    "git",
    ["-c", "user.email=test@example.com", "-c", "user.name=test", "-c", "commit.gpgsign=false", "commit", "-qm", "base"],
    { cwd: root },
  );
  assert.equal(ratchet(root, ["init"]).status, 0);
  assert.equal(start(root, "src/**").status, 0);
  const id = fs.readFileSync(path.join(root, ".ratchet", "current"), "utf8").trim();

  assert.equal(guardWrite(root, path.join(root, "src", "a.js")).status, 0);
  fs.mkdirSync(path.join(root, "src"));
  fs.writeFileSync(path.join(root, "src", "a.js"), "a\n");
  fs.writeFileSync(path.join(root, "src", "b.js"), "b\n");
  assert.equal(ratchet(root, ["check"]).status, 0);

  const refused = ratchet(root, ["done"]);
  assert.equal(refused.status, 1);
  assert.match(refused.stderr, /1 changed path\(s\) were not observed/);
  assert.match(refused.stderr, /src\/b\.js/);

  const allowed = ratchet(root, ["done", "--allow-unobserved", "generated beside the task file"]);
  assert.equal(allowed.status, 0, allowed.stderr);
  assert.match(allowed.stdout, /changed: 2 path\(s\), all in scope \(1 observed, 1 unobserved\)/);
  assert.match(allowed.stdout, /allowed: 1 unobserved path\(s\): generated beside the task file/);

  const result = JSON.parse(fs.readFileSync(path.join(root, ".ratchet", "runs", id, "result.json"), "utf8"));
  assert.equal(result.exceptions[0].kind, "unobserved-writes");
  assert.deepEqual(result.exceptions[0].paths, ["src/b.js"]);

  // The certificate must name what the run accepted, not only count amendments.
  const evidence = ratchet(root, ["evidence"]);
  assert.equal(evidence.status, 0, evidence.stderr);
  assert.match(evidence.stdout, /1 accepted/);
  assert.match(evidence.stdout, /unobserved-writes: generated beside the task file/);
  assert.match(evidence.stdout, /src\/b\.js/);
});

test("evidence: a scratch file after the check does not block done", (t) => {
  const root = dir(t, "ratchet-evidence-scratch-");
  spawnSync("git", ["init", "-q"], { cwd: root });
  fs.writeFileSync(path.join(root, "package.json"), JSON.stringify({ name: "scratch", private: true }));
  spawnSync("git", ["add", "-A"], { cwd: root });
  spawnSync(
    "git",
    ["-c", "user.email=test@example.com", "-c", "user.name=test", "-c", "commit.gpgsign=false", "commit", "-qm", "base"],
    { cwd: root },
  );
  assert.equal(ratchet(root, ["init"]).status, 0);
  assert.equal(start(root, "src/**").status, 0);
  assert.equal(ratchet(root, ["check"]).status, 0);

  fs.mkdirSync(path.join(root, "tmp"));
  fs.writeFileSync(path.join(root, "tmp", "probe.md"), "throwaway\n");

  const done = ratchet(root, ["done"]);
  assert.equal(done.status, 0, done.stderr);
  assert.match(done.stdout, /changed: 0 path\(s\)/);
});

test("evidence: a zero-write git change can be accepted as an exception", (t) => {  const root = dir(t, "ratchet-evidence-git-");
  spawnSync("git", ["init", "-q"], { cwd: root });
  fs.writeFileSync(path.join(root, "package.json"), JSON.stringify({ name: "evidence", private: true }));
  spawnSync("git", ["add", "-A"], { cwd: root });
  spawnSync(
    "git",
    ["-c", "user.email=test@example.com", "-c", "user.name=test", "-c", "commit.gpgsign=false", "commit", "-qm", "base"],
    { cwd: root },
  );
  assert.equal(ratchet(root, ["init"]).status, 0);
  assert.equal(start(root, "src/**").status, 0);
  const id = fs.readFileSync(path.join(root, ".ratchet", "current"), "utf8").trim();

  fs.mkdirSync(path.join(root, "src"));
  fs.writeFileSync(path.join(root, "src", "a.js"), "a\n");
  assert.equal(ratchet(root, ["check"]).status, 0);

  const accepted = ratchet(root, ["done", "--allow-unobserved", "written under the superseded contract"]);
  assert.equal(accepted.status, 0, accepted.stderr);
  assert.match(accepted.stdout, /\(0 observed, 1 unobserved\)/);
  assert.match(accepted.stdout, /allowed: 1 unobserved path\(s\): written under the superseded contract/);

  const result = JSON.parse(fs.readFileSync(path.join(root, ".ratchet", "runs", id, "result.json"), "utf8"));
  assert.deepEqual(result.exceptions[0].paths, ["src/a.js"]);
});

test("evidence: an observed write makes the same git change certifiable", (t) => {
  const root = dir(t, "ratchet-evidence-git-");
  spawnSync("git", ["init", "-q"], { cwd: root });
  fs.writeFileSync(path.join(root, "package.json"), JSON.stringify({ name: "evidence", private: true }));
  spawnSync("git", ["add", "-A"], { cwd: root });
  spawnSync(
    "git",
    ["-c", "user.email=test@example.com", "-c", "user.name=test", "-c", "commit.gpgsign=false", "commit", "-qm", "base"],
    { cwd: root },
  );
  assert.equal(ratchet(root, ["init"]).status, 0);
  assert.equal(start(root, "src/**").status, 0);
  assert.equal(guardWrite(root, path.join(root, "src", "a.js")).status, 0);
  fs.mkdirSync(path.join(root, "src"));
  fs.writeFileSync(path.join(root, "src", "a.js"), "export const a = 1\n");
  assert.equal(ratchet(root, ["check"]).status, 0);

  const done = ratchet(root, ["done"]);
  assert.equal(done.status, 0, done.stderr);
  assert.match(done.stdout, /files: 1  writes: 1/);
  assert.match(done.stdout, /changed: 1 path\(s\), all in scope/);
  assert.match(done.stdout, /verify:  node --version/);
  assert.match(done.stdout, /verify-1=pass \(exit 0\)/);
});

function guardDelegate(cwd, prompt, sessionId = "evidence-session") {
  return spawnSync(process.execPath, [BIN, "hook"], {
    cwd,
    encoding: "utf8",
    input: JSON.stringify({
      type: "delegate.before",
      harness: "test",
      session_id: sessionId,
      tool: "subagent",
      input: { prompt, description: "probe" },
      cwd,
    }),
  });
}

test("evidence: delegate rows are counted apart from writes", (t) => {
  const root = dir(t, "ratchet-evidence-delegate-");
  assert.equal(ratchet(root, ["init"]).status, 0);
  assert.equal(start(root).status, 0);
  const brief = ["```delegate", "goal: a", "walls: b", "verify: c", "open: none: mechanical", "```"].join("\n");
  assert.equal(guardDelegate(root, brief).status, 0);
  assert.equal(guardDelegate(root, "apply these edits").status, 2);

  const result = JSON.parse(ratchet(root, ["evidence", "--json"]).stdout);
  assert.equal(result.guard.delegates.total, 2);
  assert.equal(result.guard.delegates.denied, 1);
  assert.equal(result.guard.delegates.openNone, 1);
  assert.equal(result.guard.delegates.resumes, 0);
});

test("evidence: a session contract's unobserved refusal names --session", (t) => {
  const root = dir(t, "ratchet-evidence-hint-");
  spawnSync("git", ["init", "-q"], { cwd: root });
  fs.writeFileSync(path.join(root, "package.json"), JSON.stringify({ name: "hint", private: true }));
  spawnSync("git", ["add", "-A"], { cwd: root });
  spawnSync(
    "git",
    ["-c", "user.email=test@example.com", "-c", "user.name=test", "-c", "commit.gpgsign=false", "commit", "-qm", "base"],
    { cwd: root },
  );
  assert.equal(ratchet(root, ["init"]).status, 0);
  const started = ratchet(root, [
    "task", "start", "--session", "ev-1", "--role", "coder", "--goal", "hint",
    "--scope", "notes/**", "--verify", "node --version",
  ]);
  assert.equal(started.status, 0, started.stderr);

  fs.mkdirSync(path.join(root, "notes"));
  fs.writeFileSync(path.join(root, "notes", "a.md"), "a\n");
  assert.equal(ratchet(root, ["check", "--session", "ev-1"]).status, 0);
  const refused = ratchet(root, ["done", "--session", "ev-1"]);
  assert.equal(refused.status, 1);
  assert.match(refused.stderr, /ratchet done --session ev-1 --allow-unobserved "why"/);
});

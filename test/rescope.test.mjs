import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";

const BIN = path.join(import.meta.dirname, "..", "bin", "ratchet.mjs");

function repo(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ratchet-rescope-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  spawnSync("git", ["init", "-q"], { cwd: dir });
  fs.writeFileSync(path.join(dir, "package.json"), JSON.stringify({ name: "rescope", private: true }));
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
      session_id: "rescope-session",
      tool: "write",
      input: { path: p },
      cwd,
    }),
  });
}

function start(dir, extra = []) {
  return ratchet(dir, [
    "task", "start",
    "--session", "rescope-session",
    "--role", "coder",
    "--goal", "scope",
    "--scope", "bin/**",
    "--verify", "node --version",
    ...extra,
  ]);
}

function contractOf(dir) {
  const id = fs.readFileSync(path.join(dir, ".ratchet", "current"), "utf8").trim();
  return { id, contract: JSON.parse(fs.readFileSync(path.join(dir, ".ratchet", "runs", id, "contract.json"), "utf8")) };
}

test("rescope: widens the live contract and keeps observed-path attribution", (t) => {
  const dir = repo(t);
  assert.equal(ratchet(dir, ["init"]).status, 0);
  assert.equal(start(dir).status, 0);

  const first = guardWrite(dir, path.join(dir, "bin", "a.js"));
  assert.equal(first.status, 0, first.stderr);
  fs.mkdirSync(path.join(dir, "bin"));
  fs.writeFileSync(path.join(dir, "bin", "a.js"), "a\n");

  const denied = guardWrite(dir, path.join(dir, "adapters", "b.js"));
  assert.equal(denied.status, 2);
  assert.match(denied.stderr, /outside scope/);
  assert.match(denied.stderr, /ratchet task rescope --add "adapters\/\*\*"/);

  const rescoped = ratchet(dir, [
    "task", "rescope",
    "--add", "adapters/**",
    "--reason", "commit the adapter change",
  ]);
  assert.equal(rescoped.status, 0, rescoped.stderr);
  assert.match(rescoped.stdout, /RESCOPED/);
  assert.match(rescoped.stdout, /bin\/\*\* -> bin\/\*\*, adapters\/\*\*/);

  const { id, contract } = contractOf(dir);
  assert.deepEqual(contract.scope, ["bin/**", "adapters/**"]);
  assert.equal(contract.scopeAmendments.length, 1);
  assert.deepEqual(contract.scopeAmendments[0].added, ["adapters/**"]);
  assert.deepEqual(contract.scopeAmendments[0].from, ["bin/**"]);
  assert.match(rescoped.stdout, /same run, current unchanged/);

  const retry = guardWrite(dir, path.join(dir, "adapters", "b.js"));
  assert.equal(retry.status, 0, retry.stderr);
  fs.mkdirSync(path.join(dir, "adapters"));
  fs.writeFileSync(path.join(dir, "adapters", "b.js"), "b\n");

  assert.equal(ratchet(dir, ["check"]).status, 0);
  const done = ratchet(dir, ["done"]);
  assert.equal(done.status, 0, done.stderr);
  assert.match(done.stdout, /changed: 2 path\(s\), all in scope \(2 observed, 0 unobserved\)/);
  assert.match(done.stdout, /rescoped: commit the adapter change \(added adapters\/\*\*\)/);
  assert.doesNotMatch(done.stdout, /allow-unobserved|unobserved path/);

  const result = JSON.parse(fs.readFileSync(path.join(dir, ".ratchet", "runs", id, "result.json"), "utf8"));
  assert.deepEqual(result.scopeAmendments[0].added, ["adapters/**"]);
  assert.deepEqual(result.scopeAudit.changed, ["adapters/b.js", "bin/a.js"]);
});

test("rescope: needs a reason and an add, and only widens", (t) => {
  const dir = repo(t);
  assert.equal(ratchet(dir, ["init"]).status, 0);
  assert.equal(start(dir).status, 0);

  const noReason = ratchet(dir, ["task", "rescope", "--add", "adapters/**"]);
  assert.equal(noReason.status, 1);
  assert.match(noReason.stderr, /needs --reason/);

  const noAdd = ratchet(dir, ["task", "rescope", "--reason", "more"]);
  assert.equal(noAdd.status, 1);
  assert.match(noAdd.stderr, /needs --add/);

  const outside = ratchet(dir, ["task", "rescope", "--add", "../escape/**", "--reason", "escape"]);
  assert.equal(outside.status, 1);
  assert.match(outside.stderr, /--add \.\.\/escape\/\*\* is outside/);

  const same = ratchet(dir, ["task", "rescope", "--add", "bin/**", "--reason", "already there"]);
  assert.equal(same.status, 0, same.stderr);
  assert.match(same.stdout, /no scope change/);
  const { contract } = contractOf(dir);
  assert.equal(contract.scopeAmendments, undefined);
});

test("rescope: a worker alias cannot widen the lead's scope", (t) => {
  const dir = repo(t);
  assert.equal(ratchet(dir, ["init"]).status, 0);
  const lead = ratchet(dir, [
    "task", "start",
    "--session", "lead",
    "--role", "coder",
    "--goal", "scope",
    "--scope", "bin/**",
    "--verify", "node --version",
  ]);
  assert.equal(lead.status, 0, lead.stderr);
  const { id } = contractOf(dir);
  assert.equal(ratchet(dir, ["task", "bind", "--session", "worker", "--run", id]).status, 0);

  const denied = ratchet(dir, [
    "task", "rescope", "--session", "worker", "--add", "adapters/**", "--reason", "more",
  ]);
  assert.equal(denied.status, 1);
  assert.match(denied.stderr, /worker alias/);
});

test("rescope: a read-only contract cannot be widened", (t) => {
  const dir = repo(t);
  assert.equal(ratchet(dir, ["init"]).status, 0);
  const started = ratchet(dir, [
    "task", "start",
    "--read-only",
    "--role", "reviewer",
    "--goal", "review",
    "--scope", "src/**",
  ]);
  assert.equal(started.status, 0, started.stderr);

  const denied = ratchet(dir, ["task", "rescope", "--add", "adapters/**", "--reason", "more"]);
  assert.equal(denied.status, 1);
  assert.match(denied.stderr, /read-only/);
});

import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { posixOnly } from "./helpers.mjs";

const BIN = path.join(import.meta.dirname, "..", "bin", "ratchet.mjs");

function repo(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ratchet-shell-writes-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  spawnSync("git", ["init", "-q"], { cwd: dir });
  fs.writeFileSync(path.join(dir, "package.json"), JSON.stringify({ name: "shell-writes", private: true }));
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

function start(dir, scope = "fixtures/**") {
  return ratchet(dir, [
    "task", "start",
    "--role", "coder",
    "--goal", "shell writes",
    "--scope", scope,
    "--verify", "node --version",
  ]);
}

function guardBash(dir, command) {
  return spawnSync(process.execPath, [BIN, "guard"], {
    cwd: dir,
    encoding: "utf8",
    input: JSON.stringify({
      harness: "test",
      session_id: "shell-session",
      tool: "bash",
      input: { command },
      cwd: dir,
    }),
  });
}

function events(dir) {
  const id = fs.readFileSync(path.join(dir, ".ratchet", "current"), "utf8").trim();
  return {
    id,
    list: fs
      .readFileSync(path.join(dir, ".ratchet", "runs", id, "events.jsonl"), "utf8")
      .split("\n")
      .filter(Boolean)
      .map((line) => JSON.parse(line)),
  };
}

test("shell writes: perl -pi and a redirect are observed by their named paths", { skip: posixOnly("needs perl and a POSIX shell") }, (t) => {
  const dir = repo(t);
  assert.equal(ratchet(dir, ["init"]).status, 0);
  assert.equal(start(dir).status, 0);

  const perl = guardBash(dir, `perl -pi -e 's/a/b/' fixtures/a.txt`);
  assert.equal(perl.status, 0, perl.stderr);
  const redirect = guardBash(dir, "printf 'x' > fixtures/b.txt");
  assert.equal(redirect.status, 0, redirect.stderr);
  const glob = guardBash(dir, `perl -pi -e 's/a/b/' fixtures/*.json`);
  assert.equal(glob.status, 0, glob.stderr);

  fs.mkdirSync(path.join(dir, "fixtures"));
  fs.writeFileSync(path.join(dir, "fixtures", "a.txt"), "b\n");
  fs.writeFileSync(path.join(dir, "fixtures", "b.txt"), "x\n");
  fs.writeFileSync(path.join(dir, "fixtures", "c.json"), "{}\n");
  fs.writeFileSync(path.join(dir, "fixtures", "d.json"), "{}\n");

  assert.equal(ratchet(dir, ["check"]).status, 0);
  const done = ratchet(dir, ["done"]);
  assert.equal(done.status, 0, done.stderr);
  assert.match(done.stdout, /changed: 4 path\(s\), all in scope \(4 observed, 0 unobserved\)/);
  assert.doesNotMatch(done.stdout, /allowed:|unobserved path/);
});

test("shell writes: a script write needs the exception and the script is named", (t) => {
  const dir = repo(t);
  assert.equal(ratchet(dir, ["init"]).status, 0);
  assert.equal(start(dir).status, 0);

  const allowed = guardBash(dir, "node scripts/write-fixture.mjs");
  assert.equal(allowed.status, 0, allowed.stderr);
  const read = JSON.parse(allowed.stdout);
  assert.equal(read.op, "read");
  const { id, list } = events(dir);
  assert.equal(list.at(-1).unresolved, true);

  fs.mkdirSync(path.join(dir, "fixtures"));
  fs.writeFileSync(path.join(dir, "fixtures", "demo.json"), "{}\n");
  assert.equal(ratchet(dir, ["check"]).status, 0);

  const refused = ratchet(dir, ["done"]);
  assert.equal(refused.status, 1);
  assert.match(refused.stderr, /changed path\(s\) but the guard observed 0 writes/);
  assert.match(refused.stderr, /fixtures\/demo\.json/);
  assert.match(refused.stderr, /node scripts\/write-fixture\.mjs/);

  const accepted = ratchet(dir, ["done", "--allow-unobserved", "the fixture script wrote it"]);
  assert.equal(accepted.status, 0, accepted.stderr);
  assert.match(accepted.stdout, /unresolved writes:/);
  assert.match(accepted.stdout, /node scripts\/write-fixture\.mjs/);

  const result = JSON.parse(fs.readFileSync(path.join(dir, ".ratchet", "runs", id, "result.json"), "utf8"));
  assert.deepEqual(result.exceptions[0].paths, ["fixtures/demo.json"]);
  assert.deepEqual(result.exceptions[0].unresolved, ["node scripts/write-fixture.mjs"]);
});

test("shell writes: an out-of-scope script write is refused even with the exception flag", (t) => {
  const dir = repo(t);
  assert.equal(ratchet(dir, ["init"]).status, 0);
  assert.equal(start(dir).status, 0);

  assert.equal(guardBash(dir, "node scripts/leak.mjs").status, 0);
  fs.writeFileSync(path.join(dir, "outside.json"), "{}\n");
  assert.equal(ratchet(dir, ["check"]).status, 0);

  const refused = ratchet(dir, ["done"]);
  assert.equal(refused.status, 1);
  assert.match(refused.stderr, /outside scope/);
  assert.match(refused.stderr, /outside\.json/);

  const stillRefused = ratchet(dir, ["done", "--allow-unobserved", "not a bypass"]);
  assert.equal(stillRefused.status, 1);
  assert.match(stillRefused.stderr, /outside scope/);
});

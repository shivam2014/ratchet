import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { spawnSync } from "node:child_process";

import { BIN, runNode, tempRepo } from "./helpers.mjs";

function ratchet(cwd, args) {
  return runNode([BIN, ...args], { cwd });
}

function repo(t, pkg = null) {
  const dir = tempRepo(t, "ratchet-attestation-", pkg);
  const init = ratchet(dir, ["init"]);
  assert.equal(init.status, 0, init.stderr);
  return dir;
}

function startAttested(dir, extra = []) {
  return ratchet(dir, [
    "task",
    "start",
    "--role",
    "coder",
    "--goal",
    "review the design",
    "--scope",
    "notes/**",
    "--attest",
    ...extra,
  ]);
}

function startCommand(dir) {
  return ratchet(dir, [
    "task",
    "start",
    "--role",
    "coder",
    "--goal",
    "change code",
    "--scope",
    "src/**",
    "--verify",
    "node --version",
  ]);
}

function current(dir) {
  return fs.readFileSync(path.join(dir, ".ratchet", "current"), "utf8").trim();
}

function runDir(dir, id) {
  return path.join(dir, ".ratchet", "runs", id);
}

function checks(dir, id) {
  return JSON.parse(fs.readFileSync(path.join(runDir(dir, id), "checks.json"), "utf8"));
}

function head(dir) {
  const result = spawnSync("git", ["rev-parse", "HEAD"], { cwd: dir, encoding: "utf8" });
  return result.status === 0 ? result.stdout.trim() : null;
}

function git(dir, args) {
  return spawnSync(
    "git",
    ["-c", "user.email=test@example.com", "-c", "user.name=test", "-c", "commit.gpgsign=false", ...args],
    { cwd: dir, encoding: "utf8" },
  );
}

test("attestation: a no-command contract starts, attests, and closes", (t) => {
  const dir = repo(t);
  const started = startAttested(dir);
  assert.equal(started.status, 0, started.stderr);
  assert.match(started.stdout, /verify:\s+attestation \(no command/);

  const id = current(dir);
  const contract = JSON.parse(fs.readFileSync(path.join(runDir(dir, id), "contract.json"), "utf8"));
  assert.equal(contract.attestation, true);
  assert.deepEqual(contract.verify, []);

  const before = ratchet(dir, ["status"]);
  assert.equal(before.status, 0, before.stderr);
  assert.match(before.stdout, /verify:\s+\(none: attested check\)/);
  assert.match(before.stdout, /checks:\s+not run/);

  // A plain check must not invent a command or fall back to config checks.
  const plain = ratchet(dir, ["check"]);
  assert.equal(plain.status, 1);
  assert.match(plain.stderr, /checks by attestation, so no command runs/);
  assert.match(plain.stderr, /ratchet check --attest --by/);

  const noBy = ratchet(dir, ["check", "--attest", "--reason", "read it"]);
  assert.equal(noBy.status, 1);
  assert.match(noBy.stderr, /needs --by/);

  const noWhy = ratchet(dir, ["check", "--attest", "--by", "Ada"]);
  assert.equal(noWhy.status, 1);
  assert.match(noWhy.stderr, /needs --reason/);

  const attested = ratchet(dir, [
    "check",
    "--attest",
    "--by",
    "Ada",
    "--reason",
    "read every section and checked it against the brief",
  ]);
  assert.equal(attested.status, 0, attested.stderr);
  assert.match(attested.stdout, /ATTESTED/);
  assert.doesNotMatch(attested.stdout, /PASS/);
  assert.match(attested.stdout, /not a command result/);

  const report = checks(dir, id);
  assert.equal(report.ok, true);
  assert.equal(report.kind, "attestation");
  assert.deepEqual(report.results, []);
  assert.equal(report.attestation.by, "Ada");
  assert.equal(report.attestation.reason, "read every section and checked it against the brief");
  assert.equal(report.attestation.head, head(dir));
  assert.ok(report.attestation.at);

  const after = ratchet(dir, ["status"]);
  assert.equal(after.status, 0, after.stderr);
  assert.match(after.stdout, /checks:\s+attested by Ada \(not a command run;/);

  const done = ratchet(dir, ["done"]);
  assert.equal(done.status, 0, done.stderr);
  assert.match(done.stdout, /checks:\s+none \(attestation by Ada, not a command run\)/);
  assert.match(done.stdout, /attested: [0-9a-f]{7,}/);
  assert.doesNotMatch(done.stdout, /PASS/);

  const result = JSON.parse(fs.readFileSync(path.join(runDir(dir, id), "result.json"), "utf8"));
  assert.equal(result.verdict, "done");
  assert.equal(result.checks.kind, "attestation");
  assert.equal(result.checks.attestation.by, "Ada");
  assert.equal(result.checks.attestation.reason, "read every section and checked it against the brief");
  assert.equal(result.checks.attestation.head, head(dir));

  const evidence = ratchet(dir, ["evidence"]);
  assert.equal(evidence.status, 0, evidence.stderr);
  assert.match(evidence.stdout, /checks:\s+none \(attestation, not a command run\)/);
  assert.match(evidence.stdout, /attestation: by Ada at [0-9a-f]{7,}/);
  assert.match(evidence.stdout, /reason:\s+read every section/);
  assert.doesNotMatch(evidence.stdout, /PASS/);

  const json = ratchet(dir, ["evidence", "--json"]);
  assert.equal(json.status, 0, json.stderr);
  const parsed = JSON.parse(json.stdout);
  assert.equal(parsed.clean, true);
  assert.equal(parsed.checks.kind, "attestation");
  assert.deepEqual(parsed.checks.results, []);
  assert.equal(parsed.attestation.by, "Ada");
  assert.equal(parsed.attestation.head, head(dir));
});

test("attestation: a command-backed contract refuses an attestation", (t) => {
  const dir = repo(t);
  const started = startCommand(dir);
  assert.equal(started.status, 0, started.stderr);
  const id = current(dir);

  const refused = ratchet(dir, [
    "check",
    "--attest",
    "--by",
    "Ada",
    "--reason",
    "the command is inconvenient",
  ]);
  assert.equal(refused.status, 1);
  assert.match(refused.stderr, /command-backed; an attestation cannot replace a runnable check/);
  assert.match(refused.stderr, /ratchet check/);
  assert.equal(fs.existsSync(path.join(runDir(dir, id), "checks.json")), false);

  const check = ratchet(dir, ["check"]);
  assert.equal(check.status, 0, check.stderr);
  assert.match(check.stdout, /PASS/);
  assert.equal(checks(dir, id).results.length, 1);
});

test("attestation: a read-only contract did not declare one", (t) => {
  const dir = repo(t);
  const started = ratchet(dir, [
    "task",
    "start",
    "--role",
    "reviewer",
    "--goal",
    "read the design",
    "--scope",
    "notes/**",
  ]);
  assert.equal(started.status, 0, started.stderr);

  const refused = ratchet(dir, [
    "check",
    "--attest",
    "--by",
    "Ada",
    "--reason",
    "read the design",
  ]);
  assert.equal(refused.status, 1);
  assert.match(refused.stderr, /did not declare an attested check/);
  assert.doesNotMatch(refused.stderr, /command-backed/);
});

test("attestation: start refuses a mixed declaration and a deploy attestation", (t) => {
  const dir = repo(t);

  const mixed = startAttested(dir, ["--verify", "node --version"]);
  assert.equal(mixed.status, 1);
  assert.match(mixed.stderr, /attested contract runs no verify command/);
  assert.equal(fs.existsSync(path.join(dir, ".ratchet", "current")), false);

  const bend = startAttested(dir, ["--bend"]);
  assert.equal(bend.status, 1);
  assert.match(bend.stderr, /--bend needs a runnable proof command/);
  assert.equal(fs.existsSync(path.join(dir, ".ratchet", "current")), false);

  const deploy = ratchet(dir, [
    "task",
    "start",
    "--role",
    "deploy",
    "--goal",
    "ship main",
    "--attest",
  ]);
  assert.equal(deploy.status, 1);
  assert.match(deploy.stderr, /deploy contract needs a runnable check/);
  assert.equal(fs.existsSync(path.join(dir, ".ratchet", "current")), false);
});

test("attestation: configured checks are not adopted by an attested contract", (t) => {
  const dir = repo(t, {
    name: "attestation-config",
    private: true,
    scripts: { check: 'node -e "process.exit(0)"' },
  });
  const config = JSON.parse(fs.readFileSync(path.join(dir, ".ratchet", "config.json"), "utf8"));
  assert.equal(config.checks.length, 1);

  const started = startAttested(dir);
  assert.equal(started.status, 0, started.stderr);
  const id = current(dir);
  const contract = JSON.parse(fs.readFileSync(path.join(runDir(dir, id), "contract.json"), "utf8"));
  assert.deepEqual(contract.verify, []);

  const plain = ratchet(dir, ["check"]);
  assert.equal(plain.status, 1);
  assert.match(plain.stderr, /checks by attestation/);
  assert.doesNotMatch(plain.stdout, /PASS/);
});

test("attestation: done refuses a forged record in either direction", (t) => {
  const commandDir = repo(t);
  assert.equal(startCommand(commandDir).status, 0);
  const commandId = current(commandDir);
  fs.writeFileSync(
    path.join(runDir(commandDir, commandId), "checks.json"),
    `${JSON.stringify(
      {
        ok: true,
        kind: "attestation",
        ranAt: new Date().toISOString(),
        head: null,
        results: [],
        attestation: { by: "Ada", reason: "looked at it", head: head(commandDir) },
      },
      null,
      2,
    )}\n`,
  );
  const commandClose = ratchet(commandDir, ["done"]);
  assert.equal(commandClose.status, 1);
  assert.match(commandClose.stderr, /command-backed; an attestation cannot close it/);

  const attestedDir = repo(t);
  assert.equal(startAttested(attestedDir).status, 0);
  const attestedId = current(attestedDir);
  fs.writeFileSync(
    path.join(runDir(attestedDir, attestedId), "checks.json"),
    `${JSON.stringify(
      {
        ok: true,
        ranAt: new Date().toISOString(),
        head: head(attestedDir),
        results: [{ id: "verify-1", status: 0, durationMs: 1 }],
      },
      null,
      2,
    )}\n`,
  );
  const attestedClose = ratchet(attestedDir, ["done"]);
  assert.equal(attestedClose.status, 1);
  assert.match(attestedClose.stderr, /declares an attested check; no command result can close it/);
});

test("attestation: done refuses an attestation whose head or tree moved", (t) => {
  const dir = repo(t);
  assert.equal(startAttested(dir).status, 0);
  const id = current(dir);

  const attested = ratchet(dir, [
    "check",
    "--attest",
    "--by",
    "Ada",
    "--reason",
    "read every section",
  ]);
  assert.equal(attested.status, 0, attested.stderr);
  const report = checks(dir, id);
  assert.equal(report.attestation.head, head(dir));
  assert.match(report.attestation.tree, /^[a-f0-9]{64}$/);

  // A write after the attestation leaves the tree uncovered.
  fs.mkdirSync(path.join(dir, "notes"), { recursive: true });
  fs.writeFileSync(path.join(dir, "notes", "a.md"), "after the attestation\n");
  const moved = ratchet(dir, ["done"]);
  assert.equal(moved.status, 1);
  assert.match(moved.stderr, /working tree changed after the attestation/);
  assert.match(moved.stderr, /ratchet check --attest/);
  assert.equal(fs.existsSync(path.join(runDir(dir, id), "result.json")), false);

  // Re-record at the new tree, then move HEAD with a commit.
  const again = ratchet(dir, [
    "check",
    "--attest",
    "--by",
    "Ada",
    "--reason",
    "read every section and the new note",
  ]);
  assert.equal(again.status, 0, again.stderr);
  assert.equal(git(dir, ["add", "-A"]).status, 0);
  assert.equal(git(dir, ["commit", "-qm", "note"]).status, 0);

  const stale = ratchet(dir, ["done"]);
  assert.equal(stale.status, 1);
  assert.match(stale.stderr, /the last attestation ran on/);
  assert.match(stale.stderr, /HEAD is/);
  assert.match(stale.stderr, /ratchet check --attest/);
});

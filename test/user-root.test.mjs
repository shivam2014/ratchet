import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";

const BIN = path.join(import.meta.dirname, "..", "bin", "ratchet.mjs");

function home(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ratchet-user-root-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function envFor(root) {
  return { ...process.env, HOME: root, USERPROFILE: root };
}

function ratchet(root, args) {
  return spawnSync(process.execPath, [BIN, ...args], {
    cwd: root,
    env: envFor(root),
    encoding: "utf8",
  });
}

function hook(root, p, sessionId = null) {
  return spawnSync(process.execPath, [BIN, "hook"], {
    cwd: root,
    env: envFor(root),
    encoding: "utf8",
    input: JSON.stringify({
      type: "tool.before",
      harness: "test",
      session_id: sessionId ?? "manual",
      tool: "write",
      input: { path: p },
      cwd: root,
    }),
  });
}

function hookBash(root, command, sessionId = null) {
  return spawnSync(process.execPath, [BIN, "hook"], {
    cwd: root,
    env: envFor(root),
    encoding: "utf8",
    input: JSON.stringify({
      type: "tool.before",
      harness: "test",
      session_id: sessionId ?? "manual",
      tool: "bash",
      input: { command },
      cwd: root,
    }),
  });
}

function start(root, args) {
  return ratchet(root, [
    "task", "start",
    "--role", "coder",
    "--goal", "user root task",
    "--verify", "node --version",
    ...args,
  ]);
}

function contractFor(root, sessionId) {
  const dir = path.join(root, ".ratchet", "runs");
  for (const id of fs.readdirSync(dir)) {
    const contract = JSON.parse(fs.readFileSync(path.join(dir, id, "contract.json"), "utf8"));
    if (sessionId ? contract.session_id === sessionId : !contract.session_id) return { id, contract };
  }
  return null;
}

test("user root: a session contract coexists with the manual contract", (t) => {
  const root = home(t);
  assert.equal(ratchet(root, ["init"]).status, 0);

  const manual = start(root, ["--scope", "notes/**"]);
  assert.equal(manual.status, 0, manual.stderr);
  const manualId = fs.readFileSync(path.join(root, ".ratchet", "current"), "utf8").trim();

  const session = start(root, ["--session", "s1", "--scope", "Documents/Resume/**"]);
  assert.equal(session.status, 0, session.stderr);
  assert.match(session.stdout, /user root/);
  assert.equal(fs.readFileSync(path.join(root, ".ratchet", "current"), "utf8").trim(), manualId);

  const s1 = contractFor(root, "s1");
  assert.ok(s1, "session contract exists");
  assert.equal(s1.contract.userRoot, true);

  const inScope = hook(root, path.join(root, "Documents", "Resume", "a.tex"), "s1");
  assert.equal(inScope.status, 0, inScope.stderr);
  const inDecision = JSON.parse(inScope.stdout);
  assert.equal(inDecision.allow, true);
  assert.equal(inDecision.runId, s1.id);

  // Outside the session's own fence is another task's business: allowed, but
  // not charged to this contract.
  const outside = hook(root, path.join(root, "other", "b.txt"), "s1");
  assert.equal(outside.status, 0, outside.stderr);
  const outDecision = JSON.parse(outside.stdout);
  assert.equal(outDecision.allow, true);
  assert.equal(outDecision.runId, null);
  assert.match(outDecision.reason, /outside this user contract's scope/);

  // The manual contract still governs its own scope for the CLI.
  const manualWrite = hook(root, path.join(root, "notes", "a.md"));
  assert.equal(manualWrite.status, 0, manualWrite.stderr);
  assert.equal(JSON.parse(manualWrite.stdout).runId, manualId);

  const status = ratchet(root, ["status", "--session", "s1"]);
  assert.match(status.stdout, /last:/);
  assert.match(status.stdout, /live: 2 contract/);
  assert.match(status.stdout, /user root/);

  const broad = start(root, ["--session", "s2", "--scope", "**"]);
  assert.equal(broad.status, 1);
  assert.match(broad.stderr, /user root refuses --scope "\*\*"/);

  const mixed = hookBash(
    root,
    "printf 'x' > Documents/Resume/m.tex && printf 'y' > other/m.txt",
    "s1",
  );
  assert.equal(mixed.status, 2);
  assert.match(mixed.stderr, /^\[ratchet\] other\/m\.txt: denied/);
  assert.match(mixed.stderr, /rule:    user-root scope/);
  assert.match(mixed.stderr, /trigger: command ".*other\/m\.txt"/);
  assert.match(mixed.stderr, /caller:  owner of /);
  assert.match(
    mixed.stderr,
    /fix:     ratchet task start --force --user --attest --role coder --goal "unblock other\/m\.txt" --scope "Documents\/Resume\/\*\*" --scope "other\/\*\*"/,
  );
  assert.match(mixed.stderr, /mixed write/);
  assert.match(mixed.stderr, /segment: 2 of 2: printf 'y' > other\/m\.txt/);
  assert.doesNotMatch(mixed.stderr, /Split the command/);

  assert.equal(ratchet(root, ["check", "--session", "s1"]).status, 0);
  const done = ratchet(root, ["done", "--session", "s1"]);
  assert.equal(done.status, 0, done.stderr);
  assert.match(done.stdout, /observed path/);

  // The manual contract is still live and its certificate is its own.
  const manualStatus = ratchet(root, ["status"]);
  assert.match(manualStatus.stdout, new RegExp(`contract: ${manualId}`));
  const manualCheck = ratchet(root, ["check"]);
  assert.equal(manualCheck.status, 0, manualCheck.stderr);
  const manualDone = ratchet(root, ["done"]);
  assert.equal(manualDone.status, 0, manualDone.stderr);
});

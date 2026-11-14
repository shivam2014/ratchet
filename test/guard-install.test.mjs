import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { APPROVABLE_RULES, classifyBash } from "../lib/classify.mjs";

const BIN = path.join(import.meta.dirname, "..", "bin", "ratchet.mjs");

function repo(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ratchet-install-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  spawnSync("git", ["init", "-q"], { cwd: dir });
  fs.writeFileSync(path.join(dir, "package.json"), JSON.stringify({ name: "install", private: true }));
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

function guardInstall(cwd) {
  return spawnSync(process.execPath, [BIN, "guard"], {
    cwd,
    encoding: "utf8",
    input: JSON.stringify({
      harness: "test",
      session_id: "install-session",
      tool: "bash",
      input: { command: "ratchet install --harness opencode --user --yes" },
      cwd,
    }),
  });
}

test("install: a reinstall is an approvable hard rule; uninstall is not", () => {
  const install = classifyBash("ratchet install --harness opencode --user");
  assert.equal(install.hardDeny, true);
  assert.equal(install.hardRule, "guard-install");
  assert.equal(APPROVABLE_RULES.has("guard-install"), true);

  const dryRun = classifyBash("ratchet install --harness opencode --user --dry-run");
  assert.equal(dryRun.hardDeny, false);

  const uninstall = classifyBash("ratchet uninstall --harness opencode");
  assert.equal(uninstall.hardRule, "guard-state");
  assert.equal(APPROVABLE_RULES.has("guard-state"), false);
});

test("install: denied with the approval command, then allowed on the record", (t) => {
  const dir = repo(t);
  assert.equal(ratchet(dir, ["init"]).status, 0);
  assert.equal(
    ratchet(dir, [
      "task", "start",
      "--role", "coder",
      "--goal", "ship the adapter",
      "--scope", "adapters/**",
      "--verify", "node --version",
    ]).status,
    0,
  );

  const denied = guardInstall(dir);
  assert.equal(denied.status, 2);
  assert.match(denied.stderr, /guard install/);
  assert.match(denied.stderr, /--rule guard-install/);

  const approved = ratchet(dir, [
    "approve", "--rule", "guard-install", "--reason", "ship the adapter fix",
  ]);
  assert.equal(approved.status, 0, approved.stderr);

  const allowed = guardInstall(dir);
  assert.equal(allowed.status, 0, allowed.stderr);
  assert.match(allowed.stdout, /approved hard rule: guard-install/);

  assert.equal(ratchet(dir, ["check"]).status, 0);
  const done = ratchet(dir, ["done"]);
  assert.equal(done.status, 0, done.stderr);
  assert.match(done.stdout, /approved: guard-install \(ship the adapter fix\)/);
});

test("install: guard-state itself stays unapprovable", (t) => {
  const dir = repo(t);
  assert.equal(ratchet(dir, ["init"]).status, 0);
  assert.equal(
    ratchet(dir, [
      "task", "start",
      "--role", "coder",
      "--goal", "ship",
      "--scope", "adapters/**",
      "--verify", "node --version",
    ]).status,
    0,
  );
  const refused = ratchet(dir, ["approve", "--rule", "guard-state", "--reason", "no"]);
  assert.equal(refused.status, 1);
  assert.match(refused.stderr, /cannot be approved/);
});

import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createHash } from "node:crypto";
import { spawnSync } from "node:child_process";
import { scopePaths } from "../lib/harnesses.mjs";

const BIN = path.join(import.meta.dirname, "..", "bin", "ratchet.mjs");

function hash(file) {
  return createHash("sha256").update(fs.readFileSync(file)).digest("hex");
}

function escapeRe(value) {
  return String(value).replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function samePath(a, b) {
  const real = (p) => {
    try {
      return fs.realpathSync(p);
    } catch {
      return path.resolve(p);
    }
  };
  return real(a) === real(b);
}

function fixture(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "ratchet-install-root-"));
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "ratchet-install-home-"));
  t.after(() => {
    fs.rmSync(root, { recursive: true, force: true });
    fs.rmSync(home, { recursive: true, force: true });
  });
  spawnSync("git", ["init", "-q"], { cwd: root });
  fs.writeFileSync(
    path.join(root, "package.json"),
    JSON.stringify({ name: "install-scope", private: true, scripts: { check: "node --version" } }, null, 2),
  );
  spawnSync("git", ["add", "-A"], { cwd: root });
  spawnSync(
    "git",
    ["-c", "user.email=test@example.com", "-c", "user.name=test", "-c", "commit.gpgsign=false", "commit", "-qm", "base"],
    { cwd: root },
  );
  const init = ratchet(root, home, ["init"]);
  assert.equal(init.status, 0, init.stderr);
  return { root, home, ...scopePaths("opencode", root, home) };
}

function ratchet(root, home, args) {
  return spawnSync(process.execPath, [BIN, ...args], {
    cwd: root,
    encoding: "utf8",
    env: {
      ...process.env,
      HOME: home,
      USERPROFILE: home,
      APPDATA: path.join(home, "AppData"),
    },
  });
}

test("install: no scope converges user and project copies", (t) => {
  const { root, home, user, project } = fixture(t);

  // Nothing installed yet: the project copy is the default.
  const first = ratchet(root, home, ["install", "--harness", "opencode", "--yes"]);
  assert.equal(first.status, 0, first.stderr);
  assert.equal(fs.existsSync(project), true);
  assert.equal(fs.existsSync(user), false);
  assert.match(first.stdout, /installed: opencode \(project\)/);

  const userInstall = ratchet(root, home, ["install", "--harness", "opencode", "--user", "--yes"]);
  assert.equal(userInstall.status, 0, userInstall.stderr);
  assert.equal(fs.existsSync(user), true);

  // The project copy shadows the new adapter until it converges.
  fs.writeFileSync(project, "// old ratchet adapter\n");
  const stale = ratchet(root, home, ["status"]);
  assert.equal(stale.status, 0, stale.stderr);
  assert.match(
    stale.stdout,
    new RegExp(`STALE\\s+${escapeRe(fs.realpathSync(project))}: run ratchet install --harness opencode --project`),
  );

  const narrow = ratchet(root, home, ["install", "--harness", "opencode", "--user", "--yes"]);
  assert.equal(narrow.status, 0, narrow.stderr);
  assert.match(narrow.stdout, /WARN  stale project plugin:/);
  assert.match(narrow.stdout, /--harness opencode --project/);

  const converged = ratchet(root, home, ["install", "--harness", "opencode", "--yes"]);
  assert.equal(converged.status, 0, converged.stderr);
  assert.match(converged.stdout, /installed: opencode \(user,project\)/);
  assert.equal(hash(project), hash(user));
  assert.doesNotMatch(ratchet(root, home, ["status"]).stdout, /STALE/);

  const manifest = JSON.parse(fs.readFileSync(path.join(root, ".ratchet", "install.json"), "utf8"));
  assert.equal(manifest.installed.opencode.scope, "project,user");
  assert.ok(manifest.installed.opencode.scopes.project.paths.some((p) => samePath(p, project)));
  assert.ok(manifest.installed.opencode.scopes.user.paths.some((p) => samePath(p, user)));
});

test("install: a legacy single-scope manifest keeps its scope", (t) => {
  const { root, home, project } = fixture(t);
  assert.equal(ratchet(root, home, ["install", "--harness", "opencode", "--project", "--yes"]).status, 0);

  const file = path.join(root, ".ratchet", "install.json");
  fs.writeFileSync(
    file,
    JSON.stringify({
      version: 1,
      installed: { opencode: { scope: "project", paths: [project], at: new Date().toISOString() } },
    }),
  );

  const user = ratchet(root, home, ["install", "--harness", "opencode", "--user", "--yes"]);
  assert.equal(user.status, 0, user.stderr);

  const manifest = JSON.parse(fs.readFileSync(file, "utf8"));
  assert.deepEqual(Object.keys(manifest.installed.opencode.scopes).sort(), ["project", "user"]);
  assert.ok(manifest.installed.opencode.paths.some((p) => samePath(p, project)));
});

test("doctor: reports a stale adapter copy with the scope command", (t) => {
  const { root, home, project } = fixture(t);
  assert.equal(ratchet(root, home, ["install", "--harness", "opencode", "--project", "--yes"]).status, 0);
  fs.writeFileSync(project, "// old ratchet adapter\n");

  const doctor = ratchet(root, home, ["doctor"]);
  assert.equal(doctor.status, 0, doctor.stderr);
  assert.match(doctor.stdout, /WARN  adapter current/);
  assert.match(
    doctor.stdout,
    new RegExp(`STALE ${escapeRe(fs.realpathSync(project))}: run ratchet install --harness opencode --project`),
  );
});

import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { tempRepo } from "./helpers.mjs";

const BIN = path.join(import.meta.dirname, "..", "bin", "ratchet.mjs");
const ADAPTER = path.join(import.meta.dirname, "..", "adapters", "dsh", "ratchet.mjs");

function ratchet(cwd, args, env) {
  return spawnSync(process.execPath, [BIN, ...args], {
    cwd,
    encoding: "utf8",
    env: { ...process.env, ...env },
  });
}

function setup(t) {
  const dir = tempRepo(t, "ratchet-dsh-install-", {
    name: "dsh-install",
    scripts: { check: 'node -e "process.exit(0)"' },
  });
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "ratchet-dsh-home-"));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const dshHome = path.join(home, ".dsh");
  const env = {
    HOME: home,
    USERPROFILE: home,
    DSH_HOME: dshHome,
    DSH_AGENTS_HOME: path.join(home, ".agents"),
  };
  assert.equal(ratchet(dir, ["init"], env).status, 0);
  return {
    dir,
    home,
    dshHome,
    env,
    plugin: path.join(dshHome, "plugins", "ratchet.mjs"),
    patch: path.join(dshHome, "cordis.patch.yml"),
  };
}

test("dsh install: writes the plugin and a home patch entry, preserves user patch content", (t) => {
  const ctx = setup(t);
  fs.mkdirSync(ctx.dshHome, { recursive: true });
  fs.writeFileSync(ctx.patch, "- id: user-setting\n  config:\n    enabled: true\n");

  const install = ratchet(ctx.dir, ["install", "--harness", "dsh", "--user", "--yes"], ctx.env);
  assert.equal(install.status, 0, install.stderr + install.stdout);
  assert.equal(fs.readFileSync(ctx.plugin, "utf8"), fs.readFileSync(ADAPTER, "utf8"));
  const patch = fs.readFileSync(ctx.patch, "utf8");
  assert.match(patch, /^# >>> ratchet dsh adapter$/m);
  assert.match(patch, /^    - id: ratchet-dsh$/m);
  assert.ok(patch.includes(JSON.stringify(ctx.plugin)));
  assert.match(patch, /user-setting/);

  const again = ratchet(ctx.dir, ["install", "--harness", "dsh", "--user", "--yes"], ctx.env);
  assert.equal(again.status, 0, again.stderr + again.stdout);
  assert.match(again.stdout, /unchanged/);
  assert.equal(fs.readFileSync(ctx.patch, "utf8"), patch);

  const doctor = ratchet(ctx.dir, ["doctor", "--harness", "dsh"], ctx.env);
  assert.equal(doctor.status, 0, doctor.stderr + doctor.stdout);
  assert.match(doctor.stdout, /PASS  dsh plugin file/);
  assert.match(doctor.stdout, /PASS  dsh home patch entry/);
  assert.match(doctor.stdout, /PASS  dsh plugin current/);
  assert.match(doctor.stdout, /PASS  dsh plugin module/);
});

test("dsh install: replaces an empty profile patch and removes only its own block", (t) => {
  const ctx = setup(t);
  fs.mkdirSync(ctx.dshHome, { recursive: true });
  fs.writeFileSync(ctx.patch, "# user comment\n[]\n");
  const install = ratchet(ctx.dir, ["install", "--harness", "dsh", "--yes"], ctx.env);
  assert.equal(install.status, 0, install.stderr + install.stdout);
  const patch = fs.readFileSync(ctx.patch, "utf8");
  assert.match(patch, /# user comment/);
  assert.doesNotMatch(patch, /^\[\]\s*$/m);
  assert.match(patch, /ratchet-dsh/);

  const uninstall = ratchet(ctx.dir, ["uninstall", "--harness", "dsh", "--user"], ctx.env);
  assert.equal(uninstall.status, 0, uninstall.stderr + uninstall.stdout);
  assert.equal(fs.existsSync(ctx.plugin), false);
  const after = fs.readFileSync(ctx.patch, "utf8");
  assert.doesNotMatch(after, /ratchet-dsh/);
  assert.match(after, /# user comment/);
});

test("dsh install: removes a home patch file it created and rejects project scope", (t) => {
  const ctx = setup(t);
  const refused = ratchet(ctx.dir, ["install", "--harness", "dsh", "--project", "--yes"], ctx.env);
  assert.notEqual(refused.status, 0);
  assert.match(refused.stderr, /user scope|--user/);
  assert.equal(fs.existsSync(ctx.plugin), false);

  const install = ratchet(ctx.dir, ["install", "--harness", "dsh", "--user", "--yes"], ctx.env);
  assert.equal(install.status, 0, install.stderr + install.stdout);
  assert.equal(fs.existsSync(ctx.patch), true);
  assert.equal(ratchet(ctx.dir, ["uninstall", "--harness", "dsh", "--user"], ctx.env).status, 0);
  assert.equal(fs.existsSync(ctx.patch), false);
  assert.equal(fs.existsSync(ctx.plugin), false);
});

test("dsh install: reports a stale adapter and updates it", (t) => {
  const ctx = setup(t);
  assert.equal(ratchet(ctx.dir, ["install", "--harness", "dsh", "--user", "--yes"], ctx.env).status, 0);
  fs.appendFileSync(ctx.plugin, "\n// local drift\n");
  const stale = ratchet(ctx.dir, ["doctor", "--harness", "dsh"], ctx.env);
  assert.match(stale.stdout, /STALE/);
  const update = ratchet(ctx.dir, ["update"], ctx.env);
  assert.equal(update.status, 0, update.stderr + update.stdout);
  assert.equal(fs.readFileSync(ctx.plugin, "utf8"), fs.readFileSync(ADAPTER, "utf8"));
});

test("dsh install: status detects an installed adapter", (t) => {
  const ctx = setup(t);
  assert.equal(ratchet(ctx.dir, ["install", "--harness", "dsh", "--user", "--yes"], ctx.env).status, 0);
  const status = ratchet(ctx.dir, ["status"], ctx.env);
  assert.equal(status.status, 0, status.stderr);
  assert.match(status.stdout, /dsh/);
});

test("dsh install: the installed plugin loads in a real DSH ACP profile", (t) => {
  const found = spawnSync("sh", ["-c", "command -v dsh"], { encoding: "utf8" });
  if (found.status !== 0 || !found.stdout.trim()) {
    t.skip("dsh CLI is not installed on this host");
    return;
  }
  const ctx = setup(t);
  assert.equal(ratchet(ctx.dir, ["install", "--harness", "dsh", "--user", "--yes"], ctx.env).status, 0);
  const boot = spawnSync("dsh", ["--profile", "loadtest", "--from-default-profile", "acp"], {
    input: "",
    encoding: "utf8",
    env: { ...process.env, ...ctx.env },
    timeout: 20000,
  });
  assert.equal(boot.status, 0, `boot failed: ${boot.stderr}\n${boot.stdout}`);
  assert.doesNotMatch(boot.stderr, /failed to load|Error: ENOENT|Cannot find package/);
});

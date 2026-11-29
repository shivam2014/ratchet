import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createHash } from "node:crypto";
import { spawnSync } from "node:child_process";
import { scopePaths, planAdapterUpdates, updateAdapters } from "../lib/harnesses.mjs";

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
  // The parent computes scopePaths with its own env, while the child CLI gets
  // HOME/APPDATA in ratchet(). Isolate the parent too, or Windows looks for the
  // user copy under the runner's real AppData.
  isolatedConfig(t, home);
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

const BUNDLED_OPENCODE = "// bundled ratchet adapter\nexport const version = 2;\n";
const BUNDLED_PI = "// bundled pi ratchet extension\nexport const version = 2;\n";

/** A checkout that ships adapters, so bundled hashes are real files. */
function adapterRepo(t) {
  const repo = fs.mkdtempSync(path.join(os.tmpdir(), "ratchet-adapter-repo-"));
  t.after(() => fs.rmSync(repo, { recursive: true, force: true }));
  const write = (relative, text) => {
    const file = path.join(repo, relative);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, text);
  };
  // Both OpenCode adapter versions ship the same bytes here, so a host probe
  // choosing v1 or v2 cannot change what the test expects.
  write("adapters/opencode/ratchet.js", BUNDLED_OPENCODE);
  write("adapters/opencode/ratchet-v1.js", BUNDLED_OPENCODE);
  write("adapters/pi/ratchet.ts", BUNDLED_PI);
  write("skills/ratchet-mode/SKILL.md", "# ratchet mode\n");
  return repo;
}

function writeStale(file, text = "// old ratchet adapter\n") {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, text);
}

/** Point every platform config dir at the fixture home, then restore. */
function isolatedConfig(t, home) {
  const keys = ["APPDATA", "CLAUDE_CONFIG_DIR", "CODEX_HOME"];
  const saved = new Map(keys.map((key) => [key, process.env[key]]));
  process.env.APPDATA = path.join(home, "AppData");
  process.env.CLAUDE_CONFIG_DIR = path.join(home, ".claude");
  process.env.CODEX_HOME = path.join(home, ".codex");
  t.after(() => {
    for (const [key, value] of saved) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  });
}

test("self-update: plans and updates every stale scope, then reports the paths", (t) => {
  const { root, home } = fixture(t);
  const repo = adapterRepo(t);
  const { user, project } = scopePaths("opencode", root, home);
  writeStale(user);
  writeStale(project);

  const plan = planAdapterUpdates({ root, repoRoot: repo, home, names: ["opencode"] });
  assert.deepEqual(plan.map((item) => item.scope), ["user", "project"]);
  assert.ok(plan.every((item) => item.name === "opencode"));

  const result = updateAdapters({ root, repoRoot: repo, home, names: ["opencode"] });
  assert.deepEqual(result.skipped, []);
  assert.ok(result.updated.some((item) => samePath(item.path, user)));
  assert.ok(result.updated.some((item) => samePath(item.path, project)));
  assert.equal(fs.readFileSync(user, "utf8"), BUNDLED_OPENCODE);
  assert.equal(fs.readFileSync(project, "utf8"), BUNDLED_OPENCODE);
  assert.match(result.warnings.join("\n"), /restart the app/);
  assert.deepEqual(planAdapterUpdates({ root, repoRoot: repo, home, names: ["opencode"] }), []);
});

test("self-update: OpenCode and T3 Code share one path and one write", (t) => {
  const { root, home, project } = fixture(t);
  const repo = adapterRepo(t);
  writeStale(project);

  const plan = planAdapterUpdates({ root, repoRoot: repo, home });
  assert.equal(plan.length, 1);
  assert.equal(plan[0].name, "opencode");
  assert.equal(plan[0].scope, "project");

  const result = updateAdapters({ root, repoRoot: repo, home });
  assert.equal(result.updated.length, 1);
  assert.equal(fs.readFileSync(project, "utf8"), BUNDLED_OPENCODE);
});

test("self-update: pi updates the user and project extension", (t) => {
  const { root, home } = fixture(t);
  const repo = adapterRepo(t);
  const user = path.join(home, ".pi", "agent", "extensions", "ratchet.ts");
  const project = path.join(root, ".pi", "extensions", "ratchet.ts");
  writeStale(user);
  writeStale(project);

  const plan = planAdapterUpdates({ root, repoRoot: repo, home, names: ["pi"] });
  assert.deepEqual(plan.map((item) => item.scope), ["user", "project"]);

  const result = updateAdapters({ root, repoRoot: repo, home, names: ["pi"] });
  assert.equal(result.updated.length, 2);
  assert.equal(fs.readFileSync(user, "utf8"), BUNDLED_PI);
  assert.equal(fs.readFileSync(project, "utf8"), BUNDLED_PI);
  assert.match(result.warnings.join("\n"), /restart the session/);
});

test("self-update: a foreign plugin is skipped until forced", (t) => {
  const { root, home, project } = fixture(t);
  const repo = adapterRepo(t);
  writeStale(project, "// hand-written plugin\n");

  const blocked = updateAdapters({ root, repoRoot: repo, home, names: ["opencode"] });
  assert.equal(blocked.updated.length, 0);
  assert.equal(blocked.skipped.length, 1);
  assert.equal(fs.readFileSync(project, "utf8"), "// hand-written plugin\n");
  assert.match(blocked.actions.join("\n"), /foreign file/);

  const forced = updateAdapters({ root, repoRoot: repo, home, names: ["opencode"], force: true });
  assert.equal(forced.updated.length, 1);
  assert.equal(fs.readFileSync(project, "utf8"), BUNDLED_OPENCODE);
});

test("self-update: merged settings files are never adapter copies", (t) => {
  const { root, home } = fixture(t);
  const repo = adapterRepo(t);
  const settings = scopePaths("claude", root, home).user;
  writeStale(
    settings,
    JSON.stringify({
      hooks: {
        UserPromptSubmit: [{ hooks: [{ type: "command", command: "node ratchet hook" }] }],
      },
    }),
  );

  assert.deepEqual(planAdapterUpdates({ root, repoRoot: repo, home, names: ["claude"] }), []);
  assert.deepEqual(updateAdapters({ root, repoRoot: repo, home, names: ["claude"] }).updated, []);
});

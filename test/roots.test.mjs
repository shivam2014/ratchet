import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { pathToFileURL } from "node:url";
import { configRoot, repoBoundary, rootForEvent, targetRoot } from "../lib/roots.mjs";

const BIN = path.join(import.meta.dirname, "..", "bin", "ratchet.mjs");
const ADAPTER = path.join(import.meta.dirname, "..", "adapters", "opencode", "ratchet.js");

function temp(t, prefix = "ratchet-roots-") {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function home(t) {
  const dir = temp(t, "ratchet-roots-home-");
  fs.mkdirSync(path.join(dir, ".ratchet"), { recursive: true });
  fs.writeFileSync(path.join(dir, ".ratchet", "config.json"), "{}\n");
  fs.writeFileSync(path.join(dir, ".ratchet", "current"), "probe\n");
  return dir;
}

function gitDir(dir) {
  fs.mkdirSync(dir, { recursive: true });
  fs.mkdirSync(path.join(dir, ".git"), { recursive: true });
  return dir;
}

function worktree(main, dir) {
  fs.mkdirSync(path.join(main, ".git", "worktrees", "wt"), { recursive: true });
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, ".git"), `gitdir: ${path.join(main, ".git", "worktrees", "wt")}\n`);
  return dir;
}

function ratchet(cwd, args) {
  return spawnSync(process.execPath, [BIN, ...args], { cwd, encoding: "utf8" });
}

test("roots: config is not inherited across a repository boundary", (t) => {
  const base = home(t);
  const repo = gitDir(path.join(base, "repo"));
  fs.mkdirSync(path.join(repo, "web"), { recursive: true });
  fs.writeFileSync(path.join(repo, "web", "a.js"), "x\n");

  assert.equal(repoBoundary(path.join(repo, "web", "a.js")), repo);
  assert.equal(configRoot(path.join(repo, "web", "a.js")), null);
  // A plain file under the configured root still belongs to it.
  assert.equal(configRoot(path.join(base, "notes.md")), base);
});

test("roots: a worktree inherits its main checkout's config, not its state", (t) => {
  const base = home(t);
  const main = gitDir(path.join(base, "main"));
  fs.mkdirSync(path.join(main, ".ratchet"), { recursive: true });
  fs.writeFileSync(path.join(main, ".ratchet", "config.json"), "{}\n");
  const wt = worktree(main, path.join(base, "main-feature"));
  fs.mkdirSync(path.join(wt, "web"), { recursive: true });

  const target = targetRoot(path.join(wt, "web", "a.js"));
  assert.equal(target.repo, wt);
  assert.equal(target.root, wt);
  assert.equal(fs.existsSync(path.join(wt, ".ratchet")), false);
});

test("roots: a worktree of an unconfigured main is ungated", (t) => {
  const base = home(t);
  const main = gitDir(path.join(base, "plain"));
  const wt = worktree(main, path.join(base, "plain-feature"));
  assert.equal(configRoot(path.join(wt, "x.js")), null);
});

test("roots: a repo target outranks a live home contract", (t) => {
  const base = home(t);
  const repo = gitDir(path.join(base, "repo"));
  fs.mkdirSync(path.join(repo, ".ratchet"), { recursive: true });
  fs.writeFileSync(path.join(repo, ".ratchet", "config.json"), "{}\n");

  const root = rootForEvent(
    { tool: "write", input: { path: path.join(repo, "src", "a.ts") }, cwd: base },
    [path.join(repo, "src", "a.ts")],
    { isLive: (candidate) => candidate === base || candidate === repo },
  );
  assert.equal(root, repo);
});

test("roots: a write in an ungated worktree does not fall back to home", (t) => {
  const base = home(t);
  const wt = worktree(gitDir(path.join(base, "other")), path.join(base, "other-feature"));
  const root = rootForEvent(
    { tool: "write", input: { path: path.join(wt, "web", "a.js") }, cwd: base },
    [path.join(wt, "web", "a.js")],
    { isLive: (candidate) => candidate === base },
  );
  assert.equal(root, null);
});

test("roots: the OpenCode adapter does not call the guard for an ungated worktree", {
  // The stub is a POSIX shell script; cmd.exe cannot run it directly.
  skip: process.platform === "win32" ? "the guard stub is a POSIX shell script" : false,
}, async (t) => {
  const base = home(t);
  const wt = worktree(gitDir(path.join(base, "other")), path.join(base, "other-feature"));
  const marker = path.join(base, "calls.txt");
  const stub = path.join(base, "stub.sh");
  fs.writeFileSync(stub, `#!/bin/sh\ncat > /dev/null\nprintf '%s\\n' "$PWD" >> "${marker}"\nprintf '{"allow":true}'\n`);
  fs.chmodSync(stub, 0o755);
  process.env.RATCHET_BIN = stub;
  t.after(() => {
    delete process.env.RATCHET_BIN;
  });

  const { default: adapter } = await import(pathToFileURL(ADAPTER).href);
  const handlers = new Map();
  await adapter.setup({
    location: { directory: base },
    tool: { hook: (name, handler) => handlers.set(name, handler) },
  });
  const before = handlers.get("execute.before");
  assert.ok(before);

  await before({ sessionID: "s", tool: "write", input: { path: path.join(wt, "web", "a.js") } });
  assert.equal(fs.existsSync(marker), false, "an ungated worktree must not reach the home contract");

  await before({ sessionID: "s", tool: "write", input: { path: path.join(base, "notes.md") } });
  assert.equal(fs.existsSync(marker), true, "a file under the configured home root is still guarded");
});

test("roots: ratchet init in a worktree inherits checks and stays local", (t) => {
  const base = temp(t);
  const main = path.join(base, "main");
  fs.mkdirSync(main);
  spawnSync("git", ["init", "-q"], { cwd: main });
  fs.writeFileSync(
    path.join(main, "package.json"),
    JSON.stringify({ name: "main", private: true, scripts: { check: "node --version" } }, null, 2),
  );
  spawnSync("git", ["add", "-A"], { cwd: main });
  spawnSync(
    "git",
    ["-c", "user.email=test@example.com", "-c", "user.name=test", "-c", "commit.gpgsign=false", "commit", "-qm", "base"],
    { cwd: main },
  );
  assert.equal(ratchet(main, ["init"]).status, 0);

  const wt = path.join(base, "wt");
  const added = spawnSync("git", ["worktree", "add", "-q", wt, "-b", "feature"], { cwd: main, encoding: "utf8" });
  assert.equal(added.status, 0, added.stderr);

  const init = ratchet(wt, ["init"]);
  assert.equal(init.status, 0, init.stderr);
  assert.match(init.stdout, /inherited: 1 check\(s\) from/);

  const config = JSON.parse(fs.readFileSync(path.join(wt, ".ratchet", "config.json"), "utf8"));
  // Windows may report the same directory as an 8.3 short path or a long path.
  // Compare the directory identity, not the spelling.
  const sameDir = (a, b) => {
    const left = fs.statSync(a);
    const right = fs.statSync(b);
    return left.ino === right.ino && left.dev === right.dev;
  };
  assert.ok(sameDir(config.inheritedFrom, main), config.inheritedFrom);
  assert.deepEqual(config.checks, [{ id: "check", cmd: "npm run check" }]);
  assert.equal(fs.existsSync(path.join(main, ".ratchet", "runs")), true);
  assert.equal(fs.existsSync(path.join(wt, ".ratchet", "runs")), true);

  const start = ratchet(wt, [
    "task", "start",
    "--role", "coder",
    "--goal", "worktree task",
    "--scope", "web/**",
    "--verify", "node --version",
  ]);
  assert.equal(start.status, 0, start.stderr);
  const id = fs.readFileSync(path.join(wt, ".ratchet", "current"), "utf8").trim();
  const contract = JSON.parse(fs.readFileSync(path.join(wt, ".ratchet", "runs", id, "contract.json"), "utf8"));
  assert.equal(contract.root, fs.realpathSync(wt));
});

test("roots: task start --user refuses inside a repo", (t) => {
  const base = temp(t);
  const repo = gitDir(path.join(base, "repo"));
  const result = ratchet(repo, [
    "task", "start", "--user",
    "--role", "coder",
    "--goal", "wrong root",
    "--scope", "bin/**",
    "--verify", "node --version",
  ]);
  assert.equal(result.status, 1);
  assert.match(result.stderr, /--user roots the contract at/);
  assert.match(result.stderr, /Start it there instead/);
});

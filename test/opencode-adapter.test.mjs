import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { pathToFileURL } from "node:url";
import { detectSandbox } from "../lib/sandbox.mjs";
import { eventsPath } from "../lib/contract.mjs";
import { readJsonl } from "../lib/fsx.mjs";
import { BIN, posixOnly, shimRatchet } from "./helpers.mjs";

const ADAPTER = path.join(import.meta.dirname, "..", "adapters", "opencode", "ratchet.js");
const SANDBOX = detectSandbox();
const SANDBOX_SKIP = SANDBOX.backend ? false : `no write fence backend: ${SANDBOX.reason}`;

const loaded = await import(pathToFileURL(ADAPTER).href).then(
  (module) => ({ adapter: module.default }),
  (error) => ({ error }),
);
const skipped = loaded.error
  ? `opencode adapter cannot be imported under Node ${process.version}: ${loaded.error.message}`
  : false;

function repo(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ratchet-opencode-"));
  const bin = fs.mkdtempSync(path.join(os.tmpdir(), "ratchet-opencode-bin-"));
  t.after(() => {
    fs.rmSync(dir, { recursive: true, force: true });
    fs.rmSync(bin, { recursive: true, force: true });
  });
  spawnSync("git", ["init", "-q"], { cwd: dir });
  fs.writeFileSync(
    path.join(dir, "package.json"),
    JSON.stringify({ name: "opencode-adapter", private: true, scripts: { check: 'node -e "process.exit(0)"' } }, null, 2),
  );
  const shim = shimRatchet(bin);
  process.env.RATCHET_BIN = shim;
  return dir;
}

function ratchet(dir, args) {
  return spawnSync(process.execPath, [BIN, ...args], { cwd: dir, encoding: "utf8" });
}

function start(dir) {
  const result = ratchet(dir, [
    "task", "start",
    "--role", "coder",
    "--goal", "opencode adapter",
    "--scope", "src/**",
    "--verify", 'node -e "process.exit(0)"',
  ]);
  assert.equal(result.status, 0, result.stderr);
}

function setSandbox(dir, sandbox) {
  const file = path.join(dir, ".ratchet", "config.json");
  const config = JSON.parse(fs.readFileSync(file, "utf8"));
  config.sandbox = sandbox;
  fs.writeFileSync(file, JSON.stringify(config, null, 2));
}

async function harness(dir, opts = {}) {
  const handlers = new Map();
  await loaded.adapter.setup({
    location: {
      directory: opts.location ?? dir,
      ...(opts.project ? { project: { directory: opts.project } } : {}),
    },
    tool: {
      hook(name, handler) {
        handlers.set(name, handler);
      },
    },
  });
  return {
    before(event) {
      const handler = handlers.get("execute.before");
      assert.ok(handler, "execute.before registered");
      return handler({ sessionID: "oc-session", ...event });
    },
    after(event) {
      const handler = handlers.get("execute.after");
      assert.ok(handler, "execute.after registered");
      return handler({ sessionID: "oc-session", ...event });
    },
  };
}

test("opencode adapter: before denies outside scope and allows inside", { skip: skipped }, async (t) => {
  const dir = repo(t);
  assert.equal(ratchet(dir, ["init"]).status, 0);
  start(dir);
  const adapter = await harness(dir);

  await assert.rejects(
    () => adapter.before({ tool: "write", input: { path: "outside.txt", content: "leak" } }),
    /outside scope/,
  );
  assert.equal(await adapter.before({ tool: "write", input: { path: "src/a.ts", content: "ok" } }), undefined);
  assert.equal(await adapter.before({ tool: "read", input: { path: "README.md" } }), undefined);
});

test("opencode adapter: after throws post-check context", { skip: skipped }, async (t) => {
  const dir = repo(t);
  assert.equal(ratchet(dir, ["init"]).status, 0);
  start(dir);
  const configFile = path.join(dir, ".ratchet", "config.json");
  const config = JSON.parse(fs.readFileSync(configFile, "utf8"));
  config.post = [{ id: "lint", cmd: "node lint.mjs {files}" }];
  fs.writeFileSync(configFile, JSON.stringify(config, null, 2));
  fs.writeFileSync(path.join(dir, "lint.mjs"), 'console.error("lint failed: " + process.argv.slice(2).join(" "));\nprocess.exit(1);\n');
  fs.mkdirSync(path.join(dir, "src"), { recursive: true });
  fs.writeFileSync(path.join(dir, "src", "a.ts"), "export const a = 1\n");
  const adapter = await harness(dir);

  await assert.rejects(
    () =>
      adapter.after({
        tool: "write",
        input: { path: "src/a.ts" },
        result: { ok: true },
      }),
    /post checks failed: lint/,
  );
});

test("opencode adapter: no-ops outside a contract", { skip: skipped }, async (t) => {
  const dir = repo(t);
  const adapter = await harness(dir);
  assert.equal(await adapter.before({ tool: "write", input: { path: "x.txt" } }), undefined);
  assert.equal(await adapter.after({ tool: "write", input: { path: "x.txt" }, result: { ok: true } }), undefined);
});

test("opencode adapter: resolves the repo from the target when the session is elsewhere", { skip: skipped }, async (t) => {
  const dir = repo(t);
  assert.equal(ratchet(dir, ["init"]).status, 0);
  start(dir);
  // T3 Code hosts every thread in one instance rooted at the app workspace,
  // not the project. A call aimed at an absolute path must still find the repo.
  const elsewhere = fs.mkdtempSync(path.join(os.tmpdir(), "ratchet-opencode-elsewhere-"));
  t.after(() => fs.rmSync(elsewhere, { recursive: true, force: true }));
  const adapter = await harness(elsewhere, { location: elsewhere });

  assert.equal(
    await adapter.before({ tool: "write", input: { filePath: path.join(dir, "src/a.ts") } }),
    undefined,
  );
  await assert.rejects(
    () => adapter.before({ tool: "write", input: { filePath: path.join(dir, "outside.txt") } }),
    /outside scope/,
  );
});

test("opencode adapter: an idle ratchet repo denies writes, allows read-only bash", { skip: skipped }, async (t) => {
  const dir = repo(t);
  assert.equal(ratchet(dir, ["init"]).status, 0);
  const adapter = await harness(dir);
  await assert.rejects(
    () => adapter.before({ tool: "write", input: { path: "src/a.ts" } }),
    /No active task contract/,
  );
  assert.equal(await adapter.before({ tool: "bash", input: { command: "git status --porcelain" } }), undefined);
});

test("opencode adapter: task start is allowed when idle, denied with a live contract", { skip: skipped }, async (t) => {
  const dir = repo(t);
  assert.equal(ratchet(dir, ["init"]).status, 0);
  const idle = await harness(dir);
  assert.equal(
    await idle.before({ tool: "bash", input: { command: 'ratchet task start --goal "x" --scope "**"' } }),
    undefined,
  );

  start(dir);
  const live = await harness(dir);
  await assert.rejects(
    () => live.before({ tool: "bash", input: { command: 'ratchet task start --force --goal "y" --scope "**"' } }),
    /--force would abandon contract/,
  );
});

test("opencode adapter: disable allows writes until enable", { skip: skipped }, async (t) => {
  const dir = repo(t);
  assert.equal(ratchet(dir, ["init"]).status, 0);
  start(dir);
  const adapter = await harness(dir);

  await assert.rejects(() => adapter.before({ tool: "write", input: { path: "outside.txt" } }), /outside scope/);
  assert.equal(ratchet(dir, ["disable", "--reason", "adapter test"]).status, 0);
  assert.match(ratchet(dir, ["status"]).stdout, /DISABLED/);
  assert.equal(await adapter.before({ tool: "write", input: { path: "outside.txt" } }), undefined);
  assert.equal(ratchet(dir, ["enable"]).status, 0);
  await assert.rejects(() => adapter.before({ tool: "write", input: { path: "outside.txt" } }), /outside scope/);
});

test("opencode adapter: a broken ratchet binary fails closed", { skip: skipped }, async (t) => {
  const dir = repo(t);
  assert.equal(ratchet(dir, ["init"]).status, 0);
  start(dir);
  const adapter = await harness(dir);
  const previous = process.env.RATCHET_BIN;
  process.env.RATCHET_BIN = "/nonexistent/ratchet";
  try {
    await assert.rejects(
      () => adapter.before({ tool: "write", input: { path: "src/a.ts" } }),
      /cannot run|system cannot find|guard exited/i,
    );
  } finally {
    process.env.RATCHET_BIN = previous;
  }
});

test("opencode adapter: a crashing ratchet binary fails closed", { skip: skipped }, async (t) => {
  const dir = repo(t);
  assert.equal(ratchet(dir, ["init"]).status, 0);
  start(dir);
  const adapter = await harness(dir);
  const previous = process.env.RATCHET_BIN;
  const crash = shimRatchet(path.dirname(previous), { name: "ratchet-crash", exit: 1 });
  process.env.RATCHET_BIN = crash;
  try {
    await assert.rejects(
      () => adapter.before({ tool: "write", input: { path: "src/a.ts" } }),
      /guard exited 1|without a decision|cannot run|EPIPE/,
    );
  } finally {
    process.env.RATCHET_BIN = previous;
    fs.rmSync(crash, { force: true });
  }
});

test("opencode adapter: applies the sandbox rewrite to a bash command", { skip: skipped || SANDBOX_SKIP }, async (t) => {
  const dir = repo(t);
  assert.equal(ratchet(dir, ["init"]).status, 0);
  start(dir);
  setSandbox(dir, { enabled: true });
  const adapter = await harness(dir);

  const input = { command: "echo hello" };
  assert.equal(await adapter.before({ tool: "bash", input }), undefined);
  assert.match(input.command, /sandbox-exec -p|bwrap/);
});

test("opencode adapter: does not rewrite a bash command when the sandbox is off", { skip: skipped }, async (t) => {
  const dir = repo(t);
  assert.equal(ratchet(dir, ["init"]).status, 0);
  start(dir);
  const adapter = await harness(dir);

  const input = { command: "echo hello" };
  assert.equal(await adapter.before({ tool: "bash", input }), undefined);
  assert.equal(input.command, "echo hello");
});

test("opencode adapter: a write outside the repo is denied while a contract is live", { skip: skipped }, async (t) => {
  const dir = repo(t);
  assert.equal(ratchet(dir, ["init"]).status, 0);
  start(dir);
  const adapter = await harness(dir);
  const outside = path.join(os.homedir(), `ratchet-outside-${process.pid}.txt`);

  await assert.rejects(
    () => adapter.before({ tool: "write", input: { path: outside, content: "x" } }),
    /outside scope/,
  );
});

test("opencode adapter: a write outside the repo is not guarded while idle", { skip: skipped }, async (t) => {
  const dir = repo(t);
  assert.equal(ratchet(dir, ["init"]).status, 0);
  const adapter = await harness(dir);
  const outside = path.join(os.homedir(), `ratchet-outside-idle-${process.pid}.txt`);

  assert.equal(await adapter.before({ tool: "write", input: { path: outside, content: "x" } }), undefined);
});

test("opencode adapter: cd to another repo outranks the session workdir", { skip: skipped }, async (t) => {
  const dir = repo(t);
  assert.equal(ratchet(dir, ["init"]).status, 0);
  start(dir);
  const other = repo(t);
  assert.equal(ratchet(other, ["init"]).status, 0);
  assert.equal(
    ratchet(other, [
      "task", "start",
      "--role", "coder",
      "--goal", "other repo",
      "--scope", "lib/**",
      "--verify", "node --version",
    ]).status,
    0,
  );
  const adapter = await harness(dir);

  assert.equal(
    await adapter.before({
      tool: "bash",
      input: { workdir: dir, command: `cd ${other} && touch lib/x.ts` },
    }),
    undefined,
  );
});

test("opencode adapter: an idle user-scope .ratchet does not guard home research", { skip: skipped }, async (t) => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "ratchet-home-idle-"));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  fs.mkdirSync(path.join(home, ".ratchet"), { recursive: true });
  fs.writeFileSync(path.join(home, ".ratchet", "config.json"), JSON.stringify({ version: 1 }));
  const adapter = await harness(home);

  assert.equal(
    await adapter.before({
      tool: "bash",
      input: { workdir: home, command: 'python3 -c "print(1)"' },
    }),
    undefined,
  );
});

test(
  "opencode adapter: five concurrent hooks do not serialize",
  { skip: skipped || posixOnly("needs /bin/sh and sleep 0.5") },
  async (t) => {
    const dir = repo(t);
    assert.equal(ratchet(dir, ["init"]).status, 0);
    start(dir);
    const adapter = await harness(dir);
    const previous = process.env.RATCHET_BIN;
    const fake = path.join(path.dirname(previous), "slow-allow");
    fs.writeFileSync(fake, '#!/bin/sh\ncat >/dev/null\nsleep 0.5\nprintf \'{"allow":true}\'\n');
    fs.chmodSync(fake, 0o755);
    process.env.RATCHET_BIN = fake;
    try {
      const started = Date.now();
      const results = await Promise.all(
        Array.from({ length: 5 }, (_, i) =>
          adapter.before({ tool: "write", input: { path: path.join(dir, "src", `f${i}.js`) } }),
        ),
      );
      const elapsed = Date.now() - started;
      t.diagnostic(`5 concurrent 500ms guards: ${elapsed}ms`);
      for (const result of results) assert.equal(result, undefined);
      assert.ok(elapsed < 1800, `concurrent guards took ${elapsed}ms; serial would be at least 2500ms`);
    } finally {
      process.env.RATCHET_BIN = previous;
      fs.rmSync(fake, { force: true });
    }
  },
);

test(
  "opencode adapter: concurrent denials all fail closed",
  { skip: skipped || posixOnly("needs /bin/sh and sleep 0.5") },
  async (t) => {
    const dir = repo(t);
    assert.equal(ratchet(dir, ["init"]).status, 0);
    start(dir);
    const adapter = await harness(dir);
    const previous = process.env.RATCHET_BIN;
    const fake = path.join(path.dirname(previous), "slow-deny");
    fs.writeFileSync(
      fake,
      '#!/bin/sh\ncat >/dev/null\nsleep 0.5\nprintf \'{"allow":false,"reason":"denied by fake"}\'\nexit 2\n',
    );
    fs.chmodSync(fake, 0o755);
    process.env.RATCHET_BIN = fake;
    try {
      const started = Date.now();
      const results = await Promise.allSettled(
        Array.from({ length: 5 }, (_, i) =>
          adapter.before({ tool: "write", input: { path: path.join(dir, "src", `d${i}.js`) } }),
        ),
      );
      const elapsed = Date.now() - started;
      t.diagnostic(`5 concurrent denied guards: ${elapsed}ms`);
      for (const result of results) {
        assert.equal(result.status, "rejected");
        assert.match(result.reason.message, /denied by fake/);
      }
      assert.ok(elapsed < 1800, `concurrent denials took ${elapsed}ms; serial would be at least 2500ms`);
    } finally {
      process.env.RATCHET_BIN = previous;
      fs.rmSync(fake, { force: true });
    }
  },
);

test("opencode adapter: a subagent brief is checked before the child exists", { skip: skipped }, async (t) => {
  const dir = repo(t);
  assert.equal(ratchet(dir, ["init"]).status, 0);
  start(dir);
  const run = fs.readFileSync(path.join(dir, ".ratchet", "current"), "utf8").trim();
  const adapter = await harness(dir);

  await assert.rejects(
    () =>
      adapter.before({
        tool: "subagent",
        input: { prompt: "MUST FIX\nlib/a.js:12 rename it\nlib/b.js:9 delete it", description: "patch list" },
      }),
    /Delegate refused/,
  );
  const denied = readJsonl(eventsPath(dir, run)).find((entry) => entry.op === "delegate");
  assert.equal(denied.decision, "deny");
  assert.equal(denied.tool, "subagent");
});

test("opencode adapter: a complete delegate brief passes and keeps the prompt intact", { skip: skipped }, async (t) => {
  const dir = repo(t);
  assert.equal(ratchet(dir, ["init"]).status, 0);
  start(dir);
  const run = fs.readFileSync(path.join(dir, ".ratchet", "current"), "utf8").trim();
  const adapter = await harness(dir);
  const prompt = [
    "```delegate",
    "goal: review the adapter",
    "walls: do not change tool.before",
    "verify: npm test",
    "open: does execute.before see a subagent prompt?",
    "```",
  ].join("\n");
  const input = { prompt, agent: "explore", description: "review the adapter" };

  assert.equal(await adapter.before({ tool: "subagent", input }), undefined);
  assert.equal(input.prompt, prompt, "the child still reads its walls");

  const allowed = readJsonl(eventsPath(dir, run)).find((entry) => entry.op === "delegate");
  assert.equal(allowed.decision, "allow");
  assert.equal(allowed.delegate.open_none, false);
  assert.equal(allowed.delegate.description, "review the adapter");
});

test("opencode adapter: a delegate with no repo in its session directory stays ungated", { skip: skipped }, async (t) => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "ratchet-home-delegate-"));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  fs.mkdirSync(path.join(home, ".ratchet"), { recursive: true });
  fs.writeFileSync(path.join(home, ".ratchet", "config.json"), JSON.stringify({ version: 1 }));
  const adapter = await harness(home);

  // A delegate has no target path to resolve. When the harness reports only
  // the app workspace, the guard is not reached; the limit is in docs/t3.md.
  assert.equal(
    await adapter.before({ tool: "subagent", input: { prompt: "apply these edits" } }),
    undefined,
  );
});

test("opencode adapter: delegate_task reads its task brief and cannot fake a resume", { skip: skipped }, async (t) => {
  const dir = repo(t);
  assert.equal(ratchet(dir, ["init"]).status, 0);
  start(dir);
  const adapter = await harness(dir);
  const prompt = [
    "```delegate",
    "goal: review the adapter",
    "walls: do not change tool.before",
    "verify: npm test",
    "open: does T3 use task or prompt?",
    "```",
  ].join("\n");
  const patch = "MUST FIX\nlib/a.js:12 rename it\nlib/b.js:9 delete it";

  await assert.rejects(
    () => adapter.before({ tool: "delegate_task", input: { prompt, task: patch } }),
    /two different briefs/,
  );
  await assert.rejects(
    () => adapter.before({ tool: "delegate_task", input: { task: patch, sessionID: "ses_fabricated" } }),
    /Delegate refused/,
  );
  assert.equal(await adapter.before({ tool: "delegate_task", input: { task: prompt } }), undefined);
});

test("opencode adapter: a delegate prefers the thread's project over the app workspace", { skip: skipped }, async (t) => {
  const dir = repo(t);
  assert.equal(ratchet(dir, ["init"]).status, 0);
  start(dir);
  const run = fs.readFileSync(path.join(dir, ".ratchet", "current"), "utf8").trim();

  const home = fs.mkdtempSync(path.join(os.tmpdir(), "ratchet-home-project-"));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  fs.mkdirSync(path.join(home, ".ratchet"), { recursive: true });
  fs.writeFileSync(path.join(home, ".ratchet", "config.json"), JSON.stringify({ version: 1 }));
  const adapter = await harness(home, { location: home, project: dir });

  await assert.rejects(
    () => adapter.before({ tool: "subagent", input: { prompt: "apply these edits" } }),
    /Delegate refused/,
  );
  const prompt = [
    "```delegate",
    "goal: review the adapter",
    "walls: do not change tool.before",
    "verify: npm test",
    "open: does the project beat the workspace?",
    "```",
  ].join("\n");
  assert.equal(await adapter.before({ tool: "subagent", input: { prompt } }), undefined);

  const rows = readJsonl(eventsPath(dir, run)).filter((entry) => entry.op === "delegate");
  assert.equal(rows.length, 2);
  assert.equal(rows[0].decision, "deny");
  assert.equal(rows[1].decision, "allow");
});

import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { pathToFileURL } from "node:url";
import { eventsPath } from "../lib/contract.mjs";
import { readJsonl } from "../lib/fsx.mjs";
import { BIN, posixOnly, shimRatchet } from "./helpers.mjs";

const ADAPTER = path.join(import.meta.dirname, "..", "adapters", "dsh", "ratchet.mjs");
const loaded = await import(pathToFileURL(ADAPTER).href);
const skipped = typeof loaded.apply === "function" ? false : "dsh adapter has no apply export";

function repo(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ratchet-dsh-"));
  const bin = fs.mkdtempSync(path.join(os.tmpdir(), "ratchet-dsh-bin-"));
  t.after(() => {
    fs.rmSync(dir, { recursive: true, force: true });
    fs.rmSync(bin, { recursive: true, force: true });
  });
  spawnSync("git", ["init", "-q"], { cwd: dir });
  fs.writeFileSync(
    path.join(dir, "package.json"),
    JSON.stringify({ name: "dsh-adapter", private: true, scripts: { check: 'node -e "process.exit(0)"' } }, null, 2),
  );
  process.env.RATCHET_BIN = shimRatchet(bin);
  return dir;
}

function ratchet(dir, args) {
  return spawnSync(process.execPath, [BIN, ...args], { cwd: dir, encoding: "utf8" });
}

function start(dir, extra = []) {
  const result = ratchet(dir, [
    "task", "start",
    "--role", "coder",
    "--goal", "dsh adapter",
    "--scope", "src/**",
    "--verify", 'node -e "process.exit(0)"',
    ...extra,
  ]);
  assert.equal(result.status, 0, result.stderr);
}

function setSandbox(dir, sandbox) {
  const file = path.join(dir, ".ratchet", "config.json");
  const config = JSON.parse(fs.readFileSync(file, "utf8"));
  config.sandbox = sandbox;
  fs.writeFileSync(file, JSON.stringify(config, null, 2));
}

function harness(dir, opts = {}) {
  const handlers = new Map();
  const steered = [];
  const agent = {
    id: opts.session ?? "dsh-session",
    session: {
      id: opts.session ?? "dsh-session",
      header: {
        cwd: opts.cwd ?? dir,
        ...(opts.subagent ? { origin: "subagent", delegationDepth: 1 } : {}),
      },
    },
    steer(message) {
      steered.push(message);
    },
  };
  loaded.apply({
    on(name, handler) {
      handlers.set(name, handler);
    },
    tools: {},
    workingDirectory: {
      async ensure() {
        return opts.cwd ?? dir;
      },
    },
  });
  const signal = new AbortController().signal;
  const nextAllow = async () => ({ kind: "allow" });
  return {
    agent,
    steered,
    before(exec) {
      const handler = handlers.get("tools/pre-execute");
      assert.ok(handler, "tools/pre-execute registered");
      return handler({ name: "write", arguments: {}, agent, signal, ...exec }, nextAllow);
    },
    after(exec, result = { isError: false }) {
      const handler = handlers.get("tools/post-execute");
      assert.ok(handler, "tools/post-execute registered");
      return handler(
        { name: "write", arguments: {}, agent, signal, ...exec },
        result,
        async () => ({ kind: "accept" }),
      );
    },
    preStep(messages) {
      const handler = handlers.get("agent/pre-step");
      assert.ok(handler, "agent/pre-step registered");
      return handler(
        { agent, messages, turn: 1, step: 1, signal, modelSelection: { provider: "test", model: "test" } },
        async () => ({ kind: "enter", messages }),
      );
    },
    turnStop() {
      const handler = handlers.get("agent/turn-stopping");
      assert.ok(handler, "agent/turn-stopping registered");
      return handler({ agent, turn: 1, signal });
    },
  };
}

function userMessage(id, text) {
  return { id, role: "user", content: [{ type: "text", text }], source: { kind: "user" } };
}

const DELEGATE_BLOCK = [
  "```delegate",
  "goal: review the adapter",
  "walls: do not change tool.before",
  "verify: npm test",
  "open: does the hook see the brief?",
  "```",
].join("\n");

const PATCH_LIST = [
  "MUST FIX",
  "1. lib/a.js:12 rename it",
  "2. lib/b.js:9 delete it",
].join("\n");

test("dsh adapter: plugin exports Cordis name, inject, and apply", { skip: skipped }, () => {
  assert.equal(loaded.name, "ratchet");
  assert.ok(Array.isArray(loaded.inject));
  assert.ok(loaded.inject.includes("tools"));
  assert.equal(typeof loaded.apply, "function");
});

test("dsh adapter: before denies outside scope and allows inside", { skip: skipped }, async (t) => {
  const dir = repo(t);
  assert.equal(ratchet(dir, ["init"]).status, 0);
  start(dir);
  const adapter = harness(dir);

  const denied = await adapter.before({ name: "write", arguments: { file_path: "outside.txt", content: "leak" } });
  assert.equal(denied.kind, "deny");
  assert.match(denied.reason, /outside scope/);

  assert.deepEqual(await adapter.before({ name: "write", arguments: { file_path: "src/a.ts", content: "ok" } }), {
    kind: "allow",
  });
  assert.deepEqual(await adapter.before({ name: "read", arguments: { file_path: "README.md" } }), { kind: "allow" });
  assert.deepEqual(await adapter.before({ name: "edit", arguments: { file_path: "src/a.js" } }), { kind: "allow" });
});

test("dsh adapter: no-ops outside a contract", { skip: skipped }, async (t) => {
  const dir = repo(t);
  const adapter = harness(dir);
  assert.deepEqual(await adapter.before({ name: "write", arguments: { file_path: "x.txt" } }), { kind: "allow" });
  assert.deepEqual(await adapter.after({ name: "write", arguments: { file_path: "x.txt" } }), { kind: "accept" });
});

test("dsh adapter: resolves the repo from the target when the session is elsewhere", { skip: skipped }, async (t) => {
  const dir = repo(t);
  assert.equal(ratchet(dir, ["init"]).status, 0);
  start(dir);
  const elsewhere = fs.mkdtempSync(path.join(os.tmpdir(), "ratchet-dsh-elsewhere-"));
  t.after(() => fs.rmSync(elsewhere, { recursive: true, force: true }));
  const adapter = harness(elsewhere, { cwd: elsewhere });

  assert.deepEqual(
    await adapter.before({ name: "write", arguments: { file_path: path.join(dir, "src/a.ts") } }),
    { kind: "allow" },
  );
  const denied = await adapter.before({ name: "write", arguments: { file_path: path.join(dir, "outside.txt") } });
  assert.equal(denied.kind, "deny");
  assert.match(denied.reason, /outside scope/);
});

test("dsh adapter: an idle ratchet repo denies writes, allows read-only bash", { skip: skipped }, async (t) => {
  const dir = repo(t);
  assert.equal(ratchet(dir, ["init"]).status, 0);
  const adapter = harness(dir);

  const denied = await adapter.before({ name: "write", arguments: { file_path: "src/a.ts" } });
  assert.equal(denied.kind, "deny");
  assert.match(denied.reason, /No active task contract/);
  assert.deepEqual(await adapter.before({ name: "bash", arguments: { command: "git status --porcelain" } }), {
    kind: "allow",
  });
});

test("dsh adapter: task start is allowed when idle, denied with a live contract", { skip: skipped }, async (t) => {
  const dir = repo(t);
  assert.equal(ratchet(dir, ["init"]).status, 0);
  const idle = harness(dir);
  assert.deepEqual(
    await idle.before({ name: "bash", arguments: { command: 'ratchet task start --goal "x" --scope "**"' } }),
    { kind: "allow" },
  );

  start(dir);
  const live = harness(dir);
  const denied = await live.before({
    name: "bash",
    arguments: { command: 'ratchet task start --force --goal "y" --scope "**"' },
  });
  assert.equal(denied.kind, "deny");
  assert.match(denied.reason, /--force would abandon contract/);
});

test("dsh adapter: disable allows writes until enable", { skip: skipped }, async (t) => {
  const dir = repo(t);
  assert.equal(ratchet(dir, ["init"]).status, 0);
  start(dir);
  const adapter = harness(dir);

  let denied = await adapter.before({ name: "write", arguments: { file_path: "outside.txt" } });
  assert.equal(denied.kind, "deny");
  assert.equal(ratchet(dir, ["disable", "--reason", "adapter test"]).status, 0);
  assert.deepEqual(await adapter.before({ name: "write", arguments: { file_path: "outside.txt" } }), { kind: "allow" });
  assert.equal(ratchet(dir, ["enable"]).status, 0);
  denied = await adapter.before({ name: "write", arguments: { file_path: "outside.txt" } });
  assert.equal(denied.kind, "deny");
});

test("dsh adapter: a broken or crashing ratchet binary fails closed", { skip: skipped }, async (t) => {
  const dir = repo(t);
  assert.equal(ratchet(dir, ["init"]).status, 0);
  start(dir);
  const adapter = harness(dir);
  const previous = process.env.RATCHET_BIN;
  try {
    process.env.RATCHET_BIN = "/nonexistent/ratchet";
    let denied = await adapter.before({ name: "write", arguments: { file_path: "src/a.ts" } });
    assert.equal(denied.kind, "deny");
    assert.match(denied.reason, /cannot run|system cannot find/i);

    const crash = shimRatchet(path.dirname(previous), { name: "ratchet-crash", exit: 1 });
    process.env.RATCHET_BIN = crash;
    denied = await adapter.before({ name: "write", arguments: { file_path: "src/a.ts" } });
    assert.equal(denied.kind, "deny");
    assert.match(denied.reason, /guard exited 1|without a decision|EPIPE/i);
    fs.rmSync(crash, { force: true });
  } finally {
    process.env.RATCHET_BIN = previous;
  }
});

test("dsh adapter: sandbox stays advisory and required denies on a non-rewriting harness", { skip: skipped }, async (t) => {
  const dir = repo(t);
  assert.equal(ratchet(dir, ["init"]).status, 0);
  start(dir);
  setSandbox(dir, { enabled: true });
  const advisory = harness(dir);
  const args = { command: "echo hello" };
  assert.deepEqual(await advisory.before({ name: "bash", arguments: args }), { kind: "allow" });
  assert.equal(args.command, "echo hello");

  setSandbox(dir, { enabled: true, required: true });
  const required = harness(dir);
  const denied = await required.before({ name: "bash", arguments: { command: "echo hello" } });
  assert.equal(denied.kind, "deny");
  // Windows has no backend at all, so required denies for unavailability before
  // the non-rewriting rule is reached. Both are a denial.
  assert.match(
    denied.reason,
    /cannot rewrite tool input|cannot rewrite a bash command|Sandbox required but unavailable/,
  );
});

test("dsh adapter: after attaches post-check failures as context on the next step", { skip: skipped }, async (t) => {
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
  const adapter = harness(dir);

  const result = await adapter.after({ name: "write", arguments: { file_path: "src/a.ts" } }, { isError: false });
  assert.equal(result.kind, "accept");
  assert.equal(result.additionalContexts.length, 1);
  assert.match(result.additionalContexts[0].content[0].text, /post checks failed: lint/);
});

test("dsh adapter: a subagent brief is checked before the child exists", { skip: skipped }, async (t) => {
  const dir = repo(t);
  assert.equal(ratchet(dir, ["init"]).status, 0);
  start(dir);
  const run = fs.readFileSync(path.join(dir, ".ratchet", "current"), "utf8").trim();
  const adapter = harness(dir);

  const denied = await adapter.before({
    name: "subagent",
    arguments: { prompt: PATCH_LIST, description: "patch list" },
  });
  assert.equal(denied.kind, "deny");
  assert.match(denied.reason, /\[peer-brief\]/);

  const ratchetDenied = await adapter.before({
    name: "subagent",
    arguments: {
      prompt: `${PATCH_LIST}\nRead the code and verify it. If you disagree, propose your approach and what I missed.`,
      description: "peer brief",
    },
  });
  assert.equal(ratchetDenied.kind, "deny");
  assert.match(ratchetDenied.reason, /Delegate refused/);
  const deniedRow = readJsonl(eventsPath(dir, run)).find((entry) => entry.op === "delegate");
  assert.equal(deniedRow.decision, "deny");
  assert.equal(deniedRow.tool, "subagent");
});

test("dsh adapter: a complete delegate brief passes for DSH subagent and T3 delegate_task", { skip: skipped }, async (t) => {
  const dir = repo(t);
  assert.equal(ratchet(dir, ["init"]).status, 0);
  start(dir);
  const run = fs.readFileSync(path.join(dir, ".ratchet", "current"), "utf8").trim();
  const adapter = harness(dir);

  const input = { prompt: DELEGATE_BLOCK, description: "review the adapter" };
  assert.deepEqual(await adapter.before({ name: "subagent", arguments: input }), { kind: "allow" });
  assert.equal(input.prompt, DELEGATE_BLOCK, "the child still reads its walls");

  const t3 = harness(dir);
  assert.deepEqual(
    await t3.before({ name: "mcp__t3-code__delegate_task", arguments: { task: DELEGATE_BLOCK, role: "review" } }),
    { kind: "allow" },
  );
  const rows = readJsonl(eventsPath(dir, run)).filter((entry) => entry.op === "delegate");
  assert.equal(rows.length, 2);
  assert.equal(rows[0].decision, "allow");
  assert.equal(rows[1].tool, "delegate_task");
  assert.equal(rows[1].decision, "allow");
});

test("dsh adapter: delegate_task reads its task brief and cannot fake a resume", { skip: skipped }, async (t) => {
  const dir = repo(t);
  assert.equal(ratchet(dir, ["init"]).status, 0);
  start(dir);
  const adapter = harness(dir);

  const conflict = await adapter.before({
    name: "delegate_task",
    arguments: { prompt: DELEGATE_BLOCK, task: "A different brief with no block." },
  });
  assert.equal(conflict.kind, "deny");
  assert.match(conflict.reason, /two different briefs/);

  const fabricate = await adapter.before({
    name: "delegate_task",
    arguments: { task: "apply these edits", sessionID: "ses_fabricated" },
  });
  assert.equal(fabricate.kind, "deny");
  assert.match(fabricate.reason, /Delegate refused/);

  assert.deepEqual(
    await adapter.before({ name: "delegate_task", arguments: { task: DELEGATE_BLOCK } }),
    { kind: "allow" },
  );
});

test("dsh adapter: the peer-brief guard also runs outside a Ratchet repo", { skip: skipped }, async (t) => {
  const plain = fs.mkdtempSync(path.join(os.tmpdir(), "ratchet-dsh-plain-"));
  t.after(() => fs.rmSync(plain, { recursive: true, force: true }));
  const adapter = harness(plain);

  const denied = await adapter.before({ name: "subagent", arguments: { prompt: PATCH_LIST } });
  assert.equal(denied.kind, "deny");
  assert.match(denied.reason, /\[peer-brief\]/);
  assert.deepEqual(
    await adapter.before({ name: "subagent", arguments: { prompt: "Research the route and report what you find." } }),
    { kind: "allow" },
  );
});

test("dsh adapter: prompt.submit injects contract context once for a real user prompt", { skip: skipped }, async (t) => {
  const dir = repo(t);
  assert.equal(ratchet(dir, ["init"]).status, 0);
  start(dir, ["--session", "dsh-session"]);
  const adapter = harness(dir);
  const message = userMessage("u-1", "implement the feature");

  const first = await adapter.preStep([message]);
  assert.equal(first.kind, "enter");
  assert.equal(first.messages.length, 2);
  assert.equal(first.messages[1].role, "user");
  assert.equal(first.messages[1].source.kind, "ratchet");
  assert.match(first.messages[1].content[0].text, /task|scope|verify/i);
  assert.equal(message.content[0].text, "implement the feature");

  const second = await adapter.preStep([message]);
  assert.equal(second.messages.length, 1, "the same prompt is not injected twice");
});

test("dsh adapter: subagent prompts are not treated as user prompt submissions", { skip: skipped }, async (t) => {
  const dir = repo(t);
  assert.equal(ratchet(dir, ["init"]).status, 0);
  start(dir, ["--session", "dsh-session"]);
  const adapter = harness(dir, { subagent: true });
  const result = await adapter.preStep([userMessage("u-2", "child task")]);
  assert.equal(result.messages.length, 1);
});

test("dsh adapter: turn.stop steers the agent when checks fail and stays quiet when they pass", { skip: skipped }, async (t) => {
  const dir = repo(t);
  assert.equal(ratchet(dir, ["init"]).status, 0);
  const failed = ratchet(dir, [
    "task", "start", "--session", "dsh-session", "--role", "coder", "--goal", "dsh stop gate",
    "--scope", "src/**", "--verify", 'node -e "process.exit(1)"',
  ]);
  assert.equal(failed.status, 0, failed.stderr);
  const adapter = harness(dir);
  await adapter.turnStop();
  assert.equal(adapter.steered.length, 1);
  assert.equal(adapter.steered[0].source.kind, "ratchet");
  assert.match(adapter.steered[0].content[0].text, /checks failed/);

  assert.equal(ratchet(dir, ["abandon", "--reason", "test"]).status, 0);
  const passing = ratchet(dir, [
    "task", "start", "--session", "dsh-session", "--role", "coder", "--goal", "dsh stop pass",
    "--scope", "src/**", "--verify", 'node -e "process.exit(0)"',
  ]);
  assert.equal(passing.status, 0, passing.stderr);
  const passed = harness(dir);
  await passed.turnStop();
  assert.equal(passed.steered.length, 0);
});

test(
  "dsh adapter: concurrent pre-execute guards do not serialize",
  { skip: skipped || posixOnly("needs /bin/sh and sleep 0.2") },
  async (t) => {
    const dir = repo(t);
    assert.equal(ratchet(dir, ["init"]).status, 0);
    start(dir);
    const adapter = harness(dir);
    const previous = process.env.RATCHET_BIN;
    const fake = path.join(path.dirname(previous), "slow-allow");
    fs.writeFileSync(fake, '#!/bin/sh\ncat >/dev/null\nsleep 0.2\nprintf \'{"allow":true}\'\n');
    fs.chmodSync(fake, 0o755);
    process.env.RATCHET_BIN = fake;
    try {
      const started = Date.now();
      const results = await Promise.all(
        Array.from({ length: 5 }, (_, i) =>
          adapter.before({ name: "write", arguments: { file_path: path.join(dir, "src", `f${i}.js`) } }),
        ),
      );
      const elapsed = Date.now() - started;
      t.diagnostic(`5 concurrent 200ms guards: ${elapsed}ms`);
      for (const result of results) assert.deepEqual(result, { kind: "allow" });
      assert.ok(elapsed < 800, `concurrent guards took ${elapsed}ms; serial would be at least 1000ms`);
    } finally {
      process.env.RATCHET_BIN = previous;
      fs.rmSync(fake, { force: true });
    }
  },
);

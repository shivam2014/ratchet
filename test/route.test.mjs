import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawn, spawnSync } from "node:child_process";
import { routePrompt } from "../lib/route.mjs";
import { createContract, currentId, defaultConfig, loadConfig, saveConfig, saveContract } from "../lib/contract.mjs";

const BIN = path.join(import.meta.dirname, "..", "bin", "ratchet.mjs");

function repo(t, auto = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "ratchet-route-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  saveConfig(root, {
    ...defaultConfig(root),
    checks: [{ id: "check", cmd: 'node -e "process.exit(0)"' }],
    auto: { enabled: true, ...auto },
  });
  return root;
}

/** A repo that opted into auto but has no check a contract could run. */
function noChecksRepo(t, auto = {}) {
  const root = repo(t);
  const config = loadConfig(root);
  config.checks = [];
  config.auto = { ...config.auto, ...auto };
  saveConfig(root, config);
  return root;
}

function prompt(root, text = "build a thing", session = "s-1") {
  return {
    type: "prompt.submit",
    harness: "test",
    session_id: session,
    prompt: text,
    cwd: root,
  };
}

function run(root, args, input) {
  return spawnSync(process.execPath, [BIN, ...args], {
    cwd: root,
    input,
    encoding: "utf8",
  });
}

test("route: auto creates one contract and hashes the prompt", (t) => {
  const root = repo(t);
  const text = "build a thing with a secret prompt";
  const routed = routePrompt(root, prompt(root, text));

  assert.equal(routed.created, true);
  assert.equal(routed.contract.auto, true);
  assert.equal(routed.contract.harness, "test");
  assert.equal(routed.contract.session_id, "s-1");
  assert.deepEqual(routed.contract.scope, ["**"]);
  assert.equal(routed.contract.verify[0].cmd, 'node -e "process.exit(0)"');
  assert.match(routed.contract.goal, /^auto task [a-f0-9]{8}$/);

  const route = JSON.parse(fs.readFileSync(path.join(root, ".ratchet", "runs", routed.contract.id, "route.json"), "utf8"));
  assert.equal(route.decision, "default");
  assert.equal(route.prompt_length, text.length);
  assert.match(route.prompt_sha256, /^[a-f0-9]{64}$/);
  assert.equal(JSON.stringify(route).includes(text), false);
  assert.equal(fs.readFileSync(path.join(root, ".ratchet", "runs", routed.contract.id, "contract.json"), "utf8").includes(text), false);
});

test("route: the created contract locks the check surface", (t) => {
  const root = repo(t);
  saveConfig(root, {
    ...defaultConfig(root),
    checks: [{ id: "check", cmd: "node check.mjs" }],
    auto: { enabled: true },
  });
  fs.writeFileSync(path.join(root, "check.mjs"), "process.exit(0)\n");

  const routed = routePrompt(root, prompt(root));
  const lock = routed.contract.checksLock;

  assert.match(lock.config, /^[a-f0-9]{64}$/);
  assert.match(lock.sha256, /^[a-f0-9]{64}$/);
  assert.deepEqual(Object.keys(lock.files), ["check.mjs"]);
  const saved = JSON.parse(fs.readFileSync(path.join(root, ".ratchet", "runs", routed.contract.id, "contract.json"), "utf8"));
  assert.deepEqual(saved.checksLock, lock);
});

test("route: a second prompt in the same session reuses the contract", (t) => {
  const root = repo(t);
  const first = routePrompt(root, prompt(root, "first", "s-1"));
  const second = routePrompt(root, prompt(root, "second", "s-1"));
  assert.equal(second.created, false);
  assert.equal(second.contract.id, first.contract.id);
});

test("route: a second session gets a hint, not a second writer", (t) => {
  const root = repo(t);
  const first = routePrompt(root, prompt(root, "first", "s-1"));
  const second = routePrompt(root, prompt(root, "second", "s-2"));

  assert.equal(second.created, false);
  assert.equal(second.contract, null);
  assert.equal(second.route, null);
  assert.match(second.hint, new RegExp(`REFUSED: ${first.contract.id} is already writing`));
  assert.match(second.hint, /one shared index and staging area/);
  assert.match(second.hint, /git worktree add/);
  assert.match(second.hint, new RegExp(`ratchet task bind --session s-2 --run ${first.contract.id}`));
  assert.equal(fs.readdirSync(path.join(root, ".ratchet", "runs")).length, 1);
});

test("route: the prompt hook tells a second session how to join", (t) => {
  const root = repo(t);
  const first = run(root, ["hook"], JSON.stringify(prompt(root, "first", "s-1")));
  assert.equal(first.status, 0, first.stderr);
  const firstId = JSON.parse(first.stdout).run;

  const second = run(root, ["hook"], JSON.stringify(prompt(root, "second", "s-2")));
  assert.equal(second.status, 0, second.stderr);
  const decision = JSON.parse(second.stdout);
  assert.equal(decision.created, false);
  assert.equal(decision.run, null);
  assert.match(decision.context, new RegExp(`REFUSED: ${firstId} is already writing`));
  assert.match(decision.context, new RegExp(`ratchet task bind --session s-2 --run ${firstId}`));
  assert.equal(fs.readdirSync(path.join(root, ".ratchet", "runs")).length, 1);
});

test("route: a read-only auto role may start while a writer is live", (t) => {
  const root = repo(t);
  const writer = routePrompt(root, prompt(root, "first", "s-1"));
  assert.equal(writer.created, true);

  const config = loadConfig(root);
  config.auto = { ...config.auto, role: "reviewer" };
  saveConfig(root, config);

  const reader = routePrompt(root, prompt(root, "second", "s-2"));
  assert.equal(reader.created, true);
  assert.equal(reader.contract.readOnly, true);
  assert.equal(reader.route.readOnly, true);
});

test("route: a deploy auto policy gets no write scope, so a write is refused", (t) => {
  const root = repo(t);
  const writer = routePrompt(root, prompt(root, "first", "s-1"));
  assert.equal(writer.created, true);

  const config = loadConfig(root);
  config.auto = {
    ...config.auto,
    role: "deploy",
    gates: [{ artifact: ".ratchet/plan.md", before: ["src/**"] }],
  };
  saveConfig(root, config);

  const routed = routePrompt(root, prompt(root, "ship it", "s-2"));
  assert.equal(routed.created, true);
  assert.equal(routed.contract.role, "deploy");
  assert.deepEqual(routed.contract.scope, []);
  assert.deepEqual(routed.contract.gates, []);
  const route = JSON.parse(fs.readFileSync(path.join(root, ".ratchet", "runs", routed.contract.id, "route.json"), "utf8"));
  assert.deepEqual(route.policy.scope, []);

  const write = run(root, ["hook"], JSON.stringify({
    type: "tool.before",
    harness: "test",
    session_id: "s-2",
    tool: "write",
    input: { path: "src/foreign.ts" },
    cwd: root,
  }));
  assert.equal(write.status, 2, write.stdout);
  assert.match(write.stderr, /no write scope/);
});

test("route: an auto writer with no check is quiet at prompt time", (t) => {
  const root = noChecksRepo(t);
  const routed = routePrompt(root, prompt(root, "build a thing", "s-1"));

  assert.equal(routed.created, false);
  assert.equal(routed.contract, null);
  assert.equal(routed.route, null);
  assert.match(routed.reason, /no check that can fail/);
  assert.equal(routed.hint, undefined);
  assert.match(routed.notice, /no check can fail/);
  assert.match(routed.notice, /--attest/);
  assert.equal(routed.notice.split("\n").length, 1);
  assert.doesNotMatch(routed.notice, /REFUSED/);
  assert.equal(fs.existsSync(path.join(root, ".ratchet", "runs")), false);
  assert.equal(fs.existsSync(path.join(root, ".ratchet", "current")), false);
});

test("route: the prompt hook surfaces a missing check and leaves no writer", (t) => {
  const root = noChecksRepo(t);
  const first = run(root, ["hook"], JSON.stringify(prompt(root, "first", "s-1")));
  assert.equal(first.status, 0, first.stderr);
  const decision = JSON.parse(first.stdout);
  assert.equal(decision.created, false);
  assert.equal(decision.run, null);
  assert.match(decision.context, /no check can fail/);
  assert.doesNotMatch(decision.context, /REFUSED: auto routing/);

  const second = run(root, ["hook"], JSON.stringify(prompt(root, "second", "s-2")));
  assert.equal(second.status, 0, second.stderr);
  const other = JSON.parse(second.stdout);
  assert.equal(other.created, false);
  assert.match(other.context, /no check can fail/);
  assert.doesNotMatch(other.context, /already writing/);
  assert.equal(fs.existsSync(path.join(root, ".ratchet", "runs")), false);
});

test("route: an auto policy whose check cannot fail is refused", (t) => {
  const root = repo(t);
  const config = loadConfig(root);
  config.checks = [{ id: "check", cmd: "true" }];
  saveConfig(root, config);

  const routed = routePrompt(root, prompt(root));
  assert.equal(routed.created, false);
  assert.match(routed.notice, /cannot fail: "true"/);
});

test("route: a manual writer is not adopted past the deploy policy", (t) => {
  const root = repo(t);
  // The CLI's manual contract is current. A prompt from another session must
  // not inherit it, or the deploy policy would never apply.
  const manual = createContract(root, {
    goal: "manual writer",
    role: "coder",
    scope: ["**"],
    verify: [{ id: "check", cmd: 'node -e "process.exit(0)"' }],
    maxFiles: 12,
    maxWrites: 60,
  });
  saveContract(root, manual);
  assert.equal(currentId(root), manual.id);

  const config = loadConfig(root);
  config.auto = { ...config.auto, role: "deploy" };
  saveConfig(root, config);

  const routed = routePrompt(root, prompt(root, "ship it", "s-2"));
  assert.equal(routed.created, true);
  assert.notEqual(routed.contract.id, manual.id);
  assert.equal(routed.contract.role, "deploy");
  assert.deepEqual(routed.contract.scope, []);

  const write = run(root, ["hook"], JSON.stringify({
    type: "tool.before",
    harness: "test",
    session_id: "s-2",
    tool: "write",
    input: { path: "src/foreign.ts" },
    cwd: root,
  }));
  assert.equal(write.status, 2, write.stdout);
  assert.match(write.stderr, /no write scope/);
});

test("route: a deploy auto policy with no check is refused without an attestation", (t) => {
  const root = noChecksRepo(t, { role: "deploy" });
  const routed = routePrompt(root, prompt(root, "ship it", "s-1"));

  assert.equal(routed.created, false);
  assert.match(routed.notice, /deploy needs a check that can fail/);
  assert.doesNotMatch(routed.notice, /--attest/);
});

test("route: a read-only auto policy needs no check, as in task start", (t) => {
  const root = noChecksRepo(t, { role: "reviewer" });
  const routed = routePrompt(root, prompt(root, "review the design", "s-1"));

  assert.equal(routed.created, true);
  assert.equal(routed.contract.readOnly, true);
  assert.deepEqual(routed.contract.verify, []);
});

test("route: a user root keeps two session writers apart", (t) => {
  const root = repo(t, { scope: ["Documents/**"] });
  const previous = process.env.HOME;
  process.env.HOME = root;
  t.after(() => {
    if (previous === undefined) delete process.env.HOME;
    else process.env.HOME = previous;
  });

  const first = routePrompt(root, prompt(root, "session one", "s-user-1"));
  const second = routePrompt(root, prompt(root, "session two", "s-user-2"));
  assert.equal(first.created, true);
  assert.equal(second.created, true);
  assert.notEqual(second.contract.id, first.contract.id);
  assert.equal(currentId(root), second.contract.id);
});

test("route: concurrent prompts create one writer", { timeout: 60000 }, async (t) => {
  const root = repo(t, { scope: ["src/**"] });
  const sessions = ["c1", "c2", "c3", "c4", "c5"];
  const results = await Promise.all(
    sessions.map(
      (session) =>
        new Promise((resolve, reject) => {
          const child = spawn(process.execPath, [BIN, "hook"], { cwd: root });
          let stdout = "";
          let stderr = "";
          child.stdout.on("data", (chunk) => (stdout += chunk));
          child.stderr.on("data", (chunk) => (stderr += chunk));
          child.on("error", reject);
          child.on("close", (status) => resolve({ status, stdout, stderr }));
          child.stdin.end(JSON.stringify(prompt(root, `task ${session}`, session)));
        }),
    ),
  );

  for (const result of results) assert.equal(result.status, 0, result.stderr);
  const decisions = results.map((result) => JSON.parse(result.stdout));
  assert.equal(decisions.filter((decision) => decision.created).length, 1);
  assert.equal(fs.readdirSync(path.join(root, ".ratchet", "runs")).length, 1);
  for (const decision of decisions.filter((entry) => !entry.created)) {
    assert.match(decision.context, /already writing in this checkout/);
  }
});

test("route: auto disabled leaves the manual flow alone", (t) => {
  const root = repo(t, { enabled: false });
  const routed = routePrompt(root, prompt(root));
  assert.equal(routed.created, false);
  assert.equal(routed.contract, null);
  assert.equal(fs.existsSync(path.join(root, ".ratchet", "current")), false);
});

test("route: empty prompt does not create a contract", (t) => {
  const root = repo(t);
  const routed = routePrompt(root, prompt(root, "   "));
  assert.equal(routed.created, false);
  assert.equal(routed.contract, null);
});

test("route: prompt.submit hook creates the contract and injects the brief", (t) => {
  const root = repo(t);
  const result = run(root, ["hook"], JSON.stringify(prompt(root, "build flappy")));
  assert.equal(result.status, 0, result.stderr);
  const decision = JSON.parse(result.stdout);
  assert.equal(decision.created, true);
  assert.match(decision.context, /Task contract/);
  assert.match(decision.context, /Write scope: \*\*/);

  const id = fs.readFileSync(path.join(root, ".ratchet", "current"), "utf8").trim();
  assert.equal(decision.run, id);
  const events = fs.readFileSync(path.join(root, ".ratchet", "runs", id, "events.jsonl"), "utf8");
  assert.equal(events.includes("build flappy"), false);
  assert.match(events, /prompt_sha256/);

  const allowed = run(root, ["hook"], JSON.stringify({
    type: "tool.before",
    harness: "test",
    session_id: "s-1",
    tool: "write",
    input: { path: "src/a.ts" },
    cwd: root,
  }));
  assert.equal(allowed.status, 0, allowed.stderr);
});

test("route: prompt.submit without auto config is a silent no-op", (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "ratchet-route-manual-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const config = defaultConfig(root);
  delete config.auto;
  saveConfig(root, config);
  const result = run(root, ["hook"], JSON.stringify(prompt(root)));
  assert.equal(result.status, 0, result.stderr);
  const decision = JSON.parse(result.stdout);
  assert.equal(decision.context, null);
  assert.equal(decision.created, false);
  assert.equal(fs.existsSync(path.join(root, ".ratchet", "current")), false);
});

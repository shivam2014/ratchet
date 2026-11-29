import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";

import { summarizeSandboxEvidence } from "../lib/sandbox.mjs";
import { BIN, runNode, tempRepo } from "./helpers.mjs";

const VERIFY = "node --version";

function ratchet(cwd, args) {
  return runNode([BIN, ...args], { cwd });
}

function repo(t) {
  const dir = tempRepo(t, "ratchet-sandbox-evidence-");
  const init = ratchet(dir, ["init"]);
  assert.equal(init.status, 0, init.stderr);
  return dir;
}

function configFile(dir) {
  return path.join(dir, ".ratchet", "config.json");
}

function enableSandbox(dir) {
  const config = JSON.parse(fs.readFileSync(configFile(dir), "utf8"));
  config.sandbox = { enabled: true, required: false };
  fs.writeFileSync(configFile(dir), `${JSON.stringify(config, null, 2)}\n`);
}

function start(dir) {
  const started = ratchet(dir, [
    "task",
    "start",
    "--role",
    "coder",
    "--goal",
    "sandbox evidence",
    "--scope",
    "src/**",
    "--verify",
    VERIFY,
  ]);
  assert.equal(started.status, 0, started.stderr);
  return fs.readFileSync(path.join(dir, ".ratchet", "current"), "utf8").trim();
}

function appendDecision(dir, id, row) {
  fs.appendFileSync(
    path.join(dir, ".ratchet", "runs", id, "events.jsonl"),
    `${JSON.stringify(row)}\n`,
  );
}

function sandboxLine(dir) {
  const status = ratchet(dir, ["status"]);
  assert.equal(status.status, 0, status.stderr);
  const line = status.stdout.match(/^sandbox: (.+)$/m);
  assert.ok(line, status.stdout);
  return line[1];
}

test("sandbox evidence: an empty trail is unproven, not a backend claim", () => {
  assert.deepEqual(summarizeSandboxEvidence([]), {
    state: "unproven",
    mechanism: null,
    mechanisms: [],
    backend: null,
    fenced: 0,
    advisory: 0,
    bash: 0,
  });

  // A write or a read decision says nothing about the fence.
  assert.equal(
    summarizeSandboxEvidence([
      { tool: "write", op: "write", decision: "allow" },
      { tool: "grep", op: "read", decision: "allow" },
    ]).state,
    "unproven",
  );
});

test("sandbox evidence: only an enforced decision proves the fence acted", () => {
  const enforced = summarizeSandboxEvidence([
    { tool: "bash", op: "write", decision: "allow", sandbox: { backend: "seatbelt", enforced: true } },
    { tool: "bash", op: "write", decision: "allow", sandbox: { backend: "seatbelt", enforced: true } },
  ]);
  assert.equal(enforced.state, "on");
  assert.equal(enforced.mechanism, "seatbelt");
  assert.equal(enforced.fenced, 2);
  assert.equal(enforced.advisory, 0);

  const advisory = summarizeSandboxEvidence([
    { tool: "bash", op: "read", decision: "allow", sandbox: { backend: "seatbelt", enforced: false } },
  ]);
  assert.equal(advisory.state, "off");
  assert.equal(advisory.mechanism, null);
  assert.equal(advisory.backend, "seatbelt");
  assert.equal(advisory.advisory, 1);

  const noRecord = summarizeSandboxEvidence([{ tool: "bash", op: "read", decision: "allow" }]);
  assert.equal(noRecord.state, "off");
  assert.equal(noRecord.bash, 1);
});

test("sandbox evidence: mixed decisions report the fence and the gap", () => {
  const summary = summarizeSandboxEvidence([
    { tool: "bash", op: "write", decision: "allow", sandbox: { backend: "seatbelt", enforced: true } },
    { tool: "bash", op: "read", decision: "allow", sandbox: { backend: "seatbelt", enforced: false } },
  ]);
  assert.equal(summary.state, "on");
  assert.equal(summary.fenced, 1);
  assert.equal(summary.advisory, 1);
  assert.equal(summary.bash, 2);
});

test("sandbox status: enabled with no bash call says unproven", (t) => {
  const dir = repo(t);
  enableSandbox(dir);
  start(dir);
  assert.match(
    sandboxLine(dir),
    /^unproven \(no bash call recorded under this contract; .+\)$/,
  );
});

test("sandbox status: a fenced decision says on and names the mechanism", (t) => {
  const dir = repo(t);
  enableSandbox(dir);
  const id = start(dir);
  appendDecision(dir, id, {
    ts: new Date().toISOString(),
    harness: "opencode",
    session_id: null,
    tool: "bash",
    op: "write",
    paths: ["src/a.ts"],
    decision: "allow",
    sandbox: { backend: "seatbelt", enforced: true },
  });
  assert.equal(sandboxLine(dir), "on (seatbelt fenced 1 bash call(s))");
});

test("sandbox status: an advisory decision says off, not on", (t) => {
  const dir = repo(t);
  enableSandbox(dir);
  const id = start(dir);
  appendDecision(dir, id, {
    ts: new Date().toISOString(),
    harness: "claude",
    session_id: null,
    tool: "bash",
    op: "read",
    paths: [],
    decision: "allow",
    sandbox: { backend: "seatbelt", enforced: false },
  });
  assert.equal(
    sandboxLine(dir),
    "off (1 bash call(s) recorded without the fence; seatbelt was available)",
  );
});

test("sandbox status: an absent fence is off even before any bash call", (t) => {
  const dir = repo(t);
  start(dir);
  assert.equal(
    sandboxLine(dir),
    "off (write fence not enabled; set sandbox.enabled true to fence bash)",
  );
});

test("sandbox status: an explicitly disabled fence says disabled", (t) => {
  const dir = repo(t);
  const config = JSON.parse(fs.readFileSync(configFile(dir), "utf8"));
  config.sandbox = { enabled: false, required: false };
  fs.writeFileSync(configFile(dir), `${JSON.stringify(config, null, 2)}\n`);
  start(dir);
  assert.equal(sandboxLine(dir), "off (write fence disabled in .ratchet/config.json)");
});

test("sandbox status: task status carries the same evidence line", (t) => {
  const dir = repo(t);
  enableSandbox(dir);
  const id = start(dir);
  appendDecision(dir, id, {
    ts: new Date().toISOString(),
    harness: "opencode",
    session_id: null,
    tool: "bash",
    op: "read",
    paths: [],
    decision: "allow",
    sandbox: { backend: "bwrap", enforced: true },
  });
  const view = ratchet(dir, ["task", "status"]);
  assert.equal(view.status, 0, view.stderr);
  assert.match(view.stdout, /^sandbox:\s+on \(bwrap fenced 1 bash call\(s\)\)$/m);
});

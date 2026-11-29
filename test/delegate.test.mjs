import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { eventsPath } from "../lib/contract.mjs";
import { DELEGATE_FIELDS, DELEGATE_TEMPLATE, delegateDecision, parseDelegateBrief } from "../lib/delegate.mjs";
import { readJsonl } from "../lib/fsx.mjs";
import { BIN, tempRepo } from "./helpers.mjs";

const BRIEF = [
  "Read the container before you accept my framing.",
  "",
  "```delegate",
  "goal: make the guard see delegated calls",
  "walls:",
  "  - do not regress tool.before",
  "  - no new runtime dependency",
  "verify: npm test",
  "open: is the brief reachable before the child exists?",
  "```",
].join("\n");

const FIX_PREFIX = "  fix:     ";

/** The fix line, which must sit directly under the caller in every denial. */
function fixLine(decision) {
  const lines = String(decision.reason).split("\n");
  const caller = lines.findIndex((line) => line.startsWith("  caller:"));
  assert.ok(caller >= 0, `no caller line:\n${decision.reason}`);
  assert.ok(
    lines[caller + 1]?.startsWith(FIX_PREFIX),
    `fix is not directly under the caller:\n${decision.reason}`,
  );
  const fix = lines[caller + 1].slice(FIX_PREFIX.length).trim();
  assert.equal(decision.fix, fix, "the decision field must match the text");
  assert.ok(fix.length > 0, "the fix is empty");
  assert.doesNotMatch(fix, /<[^>]*>/, `the fix still carries a placeholder: ${fix}`);
  return fix;
}

function complete(extra = {}) {
  return {
    target_agent: "explore",
    description: "probe the guard",
    ...extra,
  };
}

function repo(t) {
  const dir = tempRepo(t, "ratchet-delegate-");
  const init = spawnSync(process.execPath, [BIN, "init"], { cwd: dir, encoding: "utf8" });
  assert.equal(init.status, 0, init.stderr);
  return dir;
}

function ratchet(dir, args) {
  return spawnSync(process.execPath, [BIN, ...args], { cwd: dir, encoding: "utf8" });
}

function start(dir, session = "s-1") {
  const result = ratchet(dir, [
    "task", "start",
    "--session", session,
    "--role", "coder",
    "--goal", "delegate briefs",
    "--scope", "src/**",
    "--verify", "node --version",
  ]);
  assert.equal(result.status, 0, result.stderr);
  return fs.readFileSync(path.join(dir, ".ratchet", "current"), "utf8").trim();
}

function hook(dir, prompt, extra = {}) {
  const event = {
    type: "delegate.before",
    harness: "opencode",
    session_id: "s-1",
    tool: "subagent",
    input: { prompt, agent: "explore", description: "probe the guard", ...extra },
    cwd: dir,
  };
  const result = spawnSync(process.execPath, [BIN, "hook"], {
    cwd: dir,
    input: JSON.stringify(event),
    encoding: "utf8",
  });
  let decision = null;
  try {
    decision = JSON.parse(result.stdout || "null");
  } catch {
    decision = null;
  }
  return { ...result, decision };
}

test("delegate: the parser reads the four walls from the block", () => {
  const parsed = parseDelegateBrief(BRIEF);
  assert.equal(parsed.found, true);
  assert.equal(parsed.closed, true);
  assert.deepEqual(parsed.missing, []);
  for (const field of DELEGATE_FIELDS) assert.ok(parsed.lengths[field] > 0, `${field} has content`);
  assert.equal(parsed.openNone, false);
});

test("delegate: a multi-line value keeps its indented lines, including a sample key", () => {
  const parsed = parseDelegateBrief(
    [
      "```delegate",
      "goal: ship it",
      "walls: never print",
      "  verify: this line is a sample, not a field",
      "verify: npm test",
      "open: none: mechanical rename",
      "```",
    ].join("\n"),
  );
  assert.deepEqual(parsed.missing, []);
  assert.ok(parsed.lengths.walls > "never print".length, "the indented sample stays in walls");
  assert.equal(parsed.openNone, true);

  const prose = parseDelegateBrief(
    ["```delegate", "goal: a", "walls: b", "verify: c", "open: None of the existing tests cover this", "```"].join("\n"),
  );
  assert.deepEqual(prose.missing, []);
  assert.equal(prose.openNone, false, "a sentence starting with None is not the none: declaration");
});

test("delegate: placeholder values do not satisfy a field", () => {
  const parsed = parseDelegateBrief(
    ["```delegate", "goal: TBD", "walls: -", "verify: TODO", "open: ?", "```"].join("\n"),
  );
  assert.deepEqual(parsed.missing, [...DELEGATE_FIELDS]);
});

test("delegate: no block means every field is missing", () => {
  const parsed = parseDelegateBrief(BRIEF.split("```delegate")[0]);
  assert.equal(parsed.found, false);
  assert.deepEqual(parsed.missing, [...DELEGATE_FIELDS]);
});

test("delegate: an unclosed fence still parses the fields it contains", () => {
  const parsed = parseDelegateBrief(["```delegate", "goal: a", "walls: b", "verify: c", "open: d"].join("\n"));
  assert.equal(parsed.found, true);
  assert.equal(parsed.closed, false);
  assert.deepEqual(parsed.missing, []);
});

test("delegate: a four-backtick fence holds a three-backtick sample", () => {
  const parsed = parseDelegateBrief(
    [
      "````delegate",
      "goal: ship it",
      "walls: the sample below stays inside walls",
      "  ```",
      "  sample: block",
      "  ```",
      "verify: npm test",
      "open: none: mechanical",
      "````",
    ].join("\n"),
  );
  assert.deepEqual(parsed.missing, []);
  assert.equal(parsed.closed, true);
  assert.ok(parsed.lengths.walls > 0);
});

test("delegate: the template itself is not a brief", () => {
  const parsed = parseDelegateBrief(DELEGATE_TEMPLATE);
  assert.equal(parsed.found, true);
  assert.deepEqual(parsed.missing, [...DELEGATE_FIELDS]);
});

test("delegate: an angle bracket inside a real answer is content", () => {
  const parsed = parseDelegateBrief(
    [
      "```delegate",
      "goal: ship the parser",
      "walls: <repo> must not be reformatted",
      "verify: npm test",
      "open: none: mechanical",
      "```",
    ].join("\n"),
  );
  assert.deepEqual(parsed.missing, []);
  assert.ok(parsed.lengths.walls > 0);
});

test("delegate: a block indented with its fence still parses", () => {
  const parsed = parseDelegateBrief(
    [
      "Context first.",
      "",
      "  ```delegate",
      "  goal: ship the parser",
      "  walls:",
      "    - do not change tool.before",
      "  verify: npm test",
      "  open: none: mechanical",
      "  ```",
    ].join("\n"),
  );
  assert.equal(parsed.found, true);
  assert.equal(parsed.closed, true);
  assert.deepEqual(parsed.missing, []);
  assert.equal(parsed.openNone, true);
});

test("delegate: an indented block with a missing field names only that field", () => {
  const parsed = parseDelegateBrief(
    ["  ```delegate", "  goal: ship", "  walls: none broken", "  ```"].join("\n"),
  );
  assert.deepEqual(parsed.missing, ["verify", "open"]);
});

test("delegate: a sample indented past the fence stays inside the wall", () => {
  const parsed = parseDelegateBrief(
    [
      "  ```delegate",
      "  goal: ship",
      "  walls:",
      "      verify: this is a sample",
      "  verify: npm test",
      "  open: none: mechanical",
      "  ```",
    ].join("\n"),
  );
  assert.deepEqual(parsed.missing, []);
  assert.ok(parsed.lengths.walls > "ship".length);
});

test("delegate: a complete brief is allowed and the decision keeps no prompt text", () => {
  const decision = delegateDecision(null, {
    input: { prompt: BRIEF, agent: "explore", description: "probe the guard" },
  });
  assert.equal(decision.allow, true);
  assert.equal(decision.op, "delegate");
  assert.equal(decision.runId, null);
  assert.equal(decision.delegate.open_none, false);
  assert.equal(decision.delegate.brief_length, BRIEF.length);
  assert.match(decision.delegate.brief_sha256, /^[0-9a-f]{64}$/);
  assert.ok(!JSON.stringify(decision).includes("make the guard see delegated calls"));
});

test("delegate: a patch list with no block is refused and the reason names the fix", () => {
  const decision = delegateDecision(null, {
    input: { prompt: "MUST FIX\nlib/a.js:12 - rename it\nlib/b.js:9 - delete it", description: "patch" },
  });
  assert.equal(decision.allow, false);
  assert.match(decision.reason, /Delegate refused/);
  assert.match(decision.reason, /```delegate/);
  assert.deepEqual(decision.delegate.missing, [...DELEGATE_FIELDS]);
});

test("delegate: a refusal carries the same rule, trigger and caller as every denial", () => {
  const decision = delegateDecision(null, {
    tool: "subagent",
    input: { prompt: "apply these edits" },
  });
  assert.equal(decision.allow, false);
  assert.equal(decision.reason.split("\n")[0], "delegate brief: denied");
  assert.match(decision.reason, /rule:    delegate-brief/);
  assert.match(decision.reason, /trigger: delegate "subagent"/);
  assert.match(decision.reason, /caller:  bystander \(no contract\)/);
  assert.equal(
    fixLine(decision),
    'add a delegate block to "prompt" with goal, walls, verify, open',
  );
  assert.equal(decision.rule, "delegate-brief");
  assert.equal(decision.trigger, "delegate");
  assert.equal(decision.caller, "bystander");
});

test("delegate: every refusal names the fix with the real field and missing keys", () => {
  const noBlock = delegateDecision(null, {
    tool: "subagent",
    input: { prompt: "apply these edits" },
  });
  assert.equal(fixLine(noBlock), 'add a delegate block to "prompt" with goal, walls, verify, open');

  const incomplete = delegateDecision(null, {
    input: { prompt: "```delegate\ngoal: ship\nwalls: none broken\n```" },
  });
  assert.equal(fixLine(incomplete), "add the missing delegate block fields: verify, open");

  const template = delegateDecision(null, { input: { prompt: DELEGATE_TEMPLATE } });
  assert.equal(fixLine(template), "fill in the delegate block fields: goal, walls, verify, open");

  const conflict = delegateDecision(null, {
    tool: "delegate_task",
    input: { prompt: BRIEF, task: "MUST FIX\nlib/a.js:12 rename it" },
  });
  assert.equal(
    fixLine(conflict),
    'pass one brief in "task" and remove the different text from "prompt"',
  );

  const noText = delegateDecision(null, { tool: "delegate_task", input: { description: "x" } });
  assert.equal(
    fixLine(noText),
    'pass the brief in "task" as a delegate block with goal, walls, verify, open',
  );

  const complete = delegateDecision(null, { input: { prompt: BRIEF } });
  assert.equal(complete.allow, true);
  assert.equal(complete.fix, undefined, "an allow carries no fix");
});

test("delegate: an incomplete block names exactly the missing fields", () => {
  const decision = delegateDecision(null, {
    input: { prompt: "```delegate\ngoal: ship\nwalls: none broken\n```" },
  });
  assert.equal(decision.allow, false);
  assert.match(decision.reason, /Missing: verify, open\./);
  assert.deepEqual(decision.delegate.missing, ["verify", "open"]);
});

test("delegate: no brief text at all is refused", () => {
  const decision = delegateDecision(null, { input: { description: "no prompt" } });
  assert.equal(decision.allow, false);
  assert.match(decision.reason, /no brief text/);
});

test("delegate: a follow-up to a running child is a resume, not a handoff", () => {
  const decision = delegateDecision(null, {
    tool: "subagent",
    input: { prompt: "also check lib/b.js", sessionID: "ses_child", description: "second round" },
  });
  assert.equal(decision.allow, true);
  assert.equal(decision.delegate.resume, true);
  assert.equal(decision.delegate.child_session_id, "ses_child");
  assert.match(decision.reason, /resume/);
});

test("delegate: two different brief fields are ambiguous and refused", () => {
  const decision = delegateDecision(null, {
    tool: "delegate_task",
    input: {
      prompt: BRIEF,
      task: "MUST FIX\nlib/a.js:12 rename it\nlib/b.js:9 delete it",
    },
  });
  assert.equal(decision.allow, false);
  assert.match(decision.reason, /two different briefs \(task, prompt\)/);
  assert.deepEqual(decision.delegate.conflict, ["task", "prompt"]);
});

test("delegate: delegate_task reads its brief from task, not prompt", () => {
  const decision = delegateDecision(null, {
    tool: "delegate_task",
    input: { task: BRIEF },
  });
  assert.equal(decision.allow, true);
  assert.equal(decision.delegate.brief_field, "task");

  const swapped = delegateDecision(null, {
    tool: "delegate_task",
    input: { prompt: BRIEF },
  });
  assert.equal(swapped.allow, true, "prompt is the fallback when task is absent");
  assert.equal(swapped.delegate.brief_field, "prompt");
});

test("delegate: identical text in two brief fields is not a conflict", () => {
  const decision = delegateDecision(null, {
    tool: "delegate_task",
    input: { prompt: BRIEF, task: BRIEF },
  });
  assert.equal(decision.allow, true);
  assert.equal(decision.delegate.brief_field, "task");
});

test("delegate: delegate_task cannot resume with an excess sessionID", () => {
  const decision = delegateDecision(null, {
    tool: "delegate_task",
    input: { task: "MUST FIX\nlib/a.js:12 rename it", sessionID: "ses_fabricated" },
  });
  assert.equal(decision.allow, false);
  assert.equal(decision.delegate.resume, undefined);
  assert.deepEqual(decision.delegate.missing, [...DELEGATE_FIELDS]);
});

test("delegate: only subagent treats a session id as a resume", () => {
  const resumed = delegateDecision(null, {
    tool: "subagent",
    input: { prompt: "also check lib/b.js", sessionID: "ses_child" },
  });
  assert.equal(resumed.allow, true);
  assert.equal(resumed.delegate.resume, true);

  const task = delegateDecision(null, {
    tool: "task",
    input: { prompt: "also check lib/b.js", sessionID: "ses_child" },
  });
  assert.equal(task.allow, false, "Claude Task has no resume");
  assert.equal(task.delegate.resume, undefined);
});

test("delegate: a recorded approval waives the block on the record", () => {
  const decision = delegateDecision(
    { id: "run-1", approvals: [{ rule: "delegate-brief", reason: "external brief format" }] },
    { input: { prompt: "apply these edits" } },
  );
  assert.equal(decision.allow, true);
  assert.equal(decision.runId, "run-1");
  assert.equal(decision.delegate.approved, true);
  assert.match(decision.reason, /waived: external brief format/);
});

test("delegate hook: pasting the template back is refused, not accepted", (t) => {
  const dir = repo(t);
  const run = start(dir);
  const result = hook(dir, `Here is the block:\n\n${DELEGATE_TEMPLATE}`);
  assert.equal(result.status, 2, result.stderr);
  assert.match(result.decision.reason, /Missing: goal, walls, verify, open/);
  const row = readJsonl(eventsPath(dir, run)).find((entry) => entry.op === "delegate");
  assert.deepEqual(row.delegate.missing, [...DELEGATE_FIELDS]);
});

test("delegate hook: a refusal exits 2 and lands in the run trail without the prompt", (t) => {
  const dir = repo(t);
  const run = start(dir);
  const marker = "SECRET-MARKER-9f3a";
  const result = hook(dir, `MUST FIX\nlib/a.js:12 ${marker}\nlib/b.js:9 delete`);
  assert.equal(result.status, 2, result.stderr);
  assert.equal(result.decision.allow, false);

  const raw = fs.readFileSync(eventsPath(dir, run), "utf8");
  assert.ok(!raw.includes(marker), "prompt text never reaches the trail");
  const rows = readJsonl(eventsPath(dir, run));
  const row = rows.find((entry) => entry.op === "delegate");
  assert.ok(row, "a delegate row was recorded");
  assert.equal(row.decision, "deny");
  assert.equal(row.tool, "subagent");
  assert.deepEqual(row.delegate.missing, [...DELEGATE_FIELDS]);
  assert.equal(row.delegate.description, "probe the guard");
  assert.equal(row.rule, "delegate-brief");
  assert.equal(row.trigger, "delegate");
  assert.equal(row.caller, "owner");

  const report = ratchet(dir, ["report", "--session", "s-1"]);
  assert.equal(report.status, 0, report.stderr);
  assert.match(report.stdout, /DENY\s+subagent\s+probe the guard\s+— brief missing: goal, walls, verify, open/);
  assert.doesNotMatch(report.stdout, /A delegated task is given as walls/, "the template stays out of the human report");
});

test("delegate hook: a complete brief is allowed and reported by description", (t) => {
  const dir = repo(t);
  const run = start(dir);
  const result = hook(dir, BRIEF);
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.decision.allow, true);

  const row = readJsonl(eventsPath(dir, run)).find((entry) => entry.op === "delegate");
  assert.equal(row.decision, "allow");
  assert.equal(row.delegate.open_none, false);
  assert.equal(row.paths.length, 0);

  const report = ratchet(dir, ["report", "--session", "s-1"]);
  assert.equal(report.status, 0, report.stderr);
  assert.match(report.stdout, /ALLOW\s+subagent\s+probe the guard/);
});

test("delegate hook: approve --rule delegate-brief waives the block for the contract", (t) => {
  const dir = repo(t);
  start(dir);
  assert.equal(hook(dir, "apply these edits").status, 2);

  const approve = ratchet(dir, ["approve", "--rule", "delegate-brief", "--reason", "external brief format", "--session", "s-1"]);
  assert.equal(approve.status, 0, approve.stderr);
  const waived = hook(dir, "apply these edits");
  assert.equal(waived.status, 0, waived.stderr);
  assert.equal(waived.decision.allow, true);
  assert.match(waived.decision.reason, /waived: external brief format/);
});

test("delegate hook: with no contract the denial goes to the unbound trail", (t) => {
  const dir = repo(t);
  const result = hook(dir, "apply these edits");
  assert.equal(result.status, 2, result.stderr);

  const unbound = readJsonl(path.join(dir, ".ratchet", "events.jsonl"));
  assert.equal(unbound.length, 1);
  assert.equal(unbound[0].op, "delegate");
  assert.equal(unbound[0].decision, "deny");

  const idle = ratchet(dir, ["report"]);
  assert.equal(idle.status, 0, idle.stderr);
  assert.match(idle.stdout, /run:\s+\(none\)/);
  assert.match(idle.stdout, /unbound: 1 decision/);
  assert.match(
    idle.stdout,
    /DENY\s+subagent\s+probe the guard\s+— brief missing: goal, walls, verify, open/,
  );

  const json = ratchet(dir, ["report", "--json"]);
  assert.equal(json.status, 0, json.stderr);
  const parsed = JSON.parse(json.stdout);
  assert.equal(parsed.summary.id, null);
  assert.equal(parsed.summary.deny, 1);
  assert.equal(parsed.events[0].op, "delegate");

  start(dir);
  const report = ratchet(dir, ["report", "--session", "s-1"]);
  assert.equal(report.status, 0, report.stderr);
  assert.match(report.stdout, /unbound: 1 decision/);
});

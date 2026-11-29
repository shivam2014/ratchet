import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { applyHistory, applyPlan, planHistory, readHistoryRecord, scanHistory } from "../lib/history.mjs";

const DAY = 86_400_000;
const NOW = Date.parse("2026-06-01T00:00:00.000Z");
const POLICY = { maxAgeDays: 30, maxBytes: null, keepDone: 1, minCompactBytes: 0 };

function root(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ratchet-history-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  fs.mkdirSync(path.join(dir, ".ratchet", "runs"), { recursive: true });
  return dir;
}

function at(daysAgo) {
  return new Date(NOW - daysAgo * DAY).toISOString();
}

function run(dir, id, options = {}) {
  const {
    daysAgo = 0,
    finished = true,
    verdict = "done",
    events = 0,
    current = false,
    checks = false,
    contract = {},
    result = {},
  } = options;
  const daily = path.join(dir, ".ratchet", "runs", id);
  fs.mkdirSync(daily, { recursive: true });
  const createdAt = options.createdAt ?? at(daysAgo);
  fs.writeFileSync(
    path.join(daily, "contract.json"),
    JSON.stringify({ version: 1, id, goal: `goal ${id}`, role: "coder", createdAt, scope: ["**"], verify: [], ...contract }),
  );
  if (finished) {
    fs.writeFileSync(
      path.join(daily, "result.json"),
      JSON.stringify({ version: 1, id, verdict, finishedAt: at(options.finishedDaysAgo ?? daysAgo), ...result }),
    );
  }
  if (checks) {
    fs.writeFileSync(path.join(daily, "checks.json"), JSON.stringify({ ok: true, ranAt: createdAt, results: [] }));
  }
  if (events) {
    const lines = [];
    for (let i = 0; i < events; i++) {
      lines.push(JSON.stringify({ at: createdAt, decision: "allow", command: `probe-${i}` }));
    }
    fs.writeFileSync(path.join(daily, "events.jsonl"), lines.join("\n") + "\n");
  }
  if (current) fs.writeFileSync(path.join(dir, ".ratchet", "current"), `${id}\n`);
  return daily;
}

function byId(scan) {
  return new Map(scan.runs.map((entry) => [entry.id, entry]));
}

test("history scan: reports age, size, and finished state, newest first", (t) => {
  const dir = root(t);
  run(dir, "old-open", { daysAgo: 40, finished: false });
  run(dir, "mid-abandoned", { daysAgo: 12, verdict: "abandoned" });
  run(dir, "new-done", { daysAgo: 2, events: 5 });

  const scan = scanHistory(dir, { now: NOW, policy: POLICY });
  assert.equal(scan.version, 1);
  assert.deepEqual(
    scan.runs.map((entry) => entry.id),
    ["new-done", "mid-abandoned", "old-open"],
  );

  const runs = byId(scan);
  assert.equal(runs.get("new-done").ageDays, 2);
  assert.equal(runs.get("new-done").ageFrom, "finished");
  assert.equal(runs.get("new-done").verdict, "done");
  assert.equal(runs.get("mid-abandoned").ageDays, 12);
  assert.equal(runs.get("old-open").ageDays, 40);
  assert.equal(runs.get("old-open").ageFrom, "created");
  assert.equal(runs.get("old-open").finished, false);
  assert.equal(runs.get("old-open").verdict, "open");
  assert.equal(runs.get("old-open").live, true);
  assert.equal(runs.get("new-done").live, false);
  assert.equal(runs.get("new-done").bytes > 0, true);
  assert.equal(runs.get("new-done").files >= 2, true);

  assert.equal(scan.totals.runs, 3);
  assert.equal(scan.totals.finished, 2);
  assert.equal(scan.totals.open, 1);
  assert.equal(scan.totals.done, 1);
  assert.equal(scan.totals.abandoned, 1);
  assert.equal(scan.totals.live, 1);
  assert.ok(scan.totals.bytes > scan.totals.finishedBytes);
  assert.equal(scan.totals.oldestFinishedAt, at(12));
  assert.equal(scan.totals.newestFinishedAt, at(2));
});

test("history: the default policy reports age but deletes nothing", (t) => {
  const dir = root(t);
  const oldest = run(dir, "done-old", { daysAgo: 400 });
  const latest = run(dir, "done-new", { daysAgo: 1 });

  const plan = planHistory(dir, { now: NOW });
  assert.equal(plan.policy.maxAgeDays, null);
  assert.deepEqual(plan.actions, []);
  assert.equal(plan.budget.overBudget, false);

  applyHistory(dir, { now: NOW, apply: true });
  assert.equal(fs.existsSync(oldest), true);
  assert.equal(fs.existsSync(latest), true);
});

test("history plan: dry-run by default, and only finished runs past the age limit move", (t) => {
  const dir = root(t);
  run(dir, "latest", { daysAgo: 1 });
  const agedDone = run(dir, "aged-done", { daysAgo: 40, checks: true, events: 2 });
  const agedAbandoned = run(dir, "aged-abandoned", { daysAgo: 40, verdict: "abandoned" });
  const unfinished = run(dir, "unfinished", { daysAgo: 400, finished: false });

  const plan = planHistory(dir, { now: NOW, policy: POLICY });
  assert.deepEqual(plan.actions.map((entry) => entry.run).sort(), ["aged-abandoned", "aged-done"]);
  assert.equal(plan.actions.every((entry) => entry.action === "remove"), true);
  assert.match(plan.actions.find((entry) => entry.run === "aged-done").reason, /older than the 30-day limit/);
  assert.deepEqual(
    plan.actions.find((entry) => entry.run === "aged-done").removed,
    ["checks.json", "contract.json", "events.jsonl", "result.json"],
  );
  assert.equal(plan.protected.some((entry) => entry.run === "latest" && entry.reason === "latest done"), true);
  assert.equal(plan.protected.some((entry) => entry.run === "unfinished" && entry.reason === "unfinished"), true);

  const dry = applyHistory(dir, { now: NOW, policy: POLICY });
  assert.equal(dry.dryRun, true);
  assert.equal(dry.applied, false);
  assert.deepEqual(dry.outcomes, []);
  assert.equal(dry.record.recorded, 0);
  assert.equal(fs.existsSync(agedDone), true);
  assert.equal(fs.existsSync(agedAbandoned), true);
  assert.equal(fs.existsSync(unfinished), true);
  assert.equal(fs.existsSync(path.join(dir, ".ratchet", "history.json")), false);
});

test("history plan: keepDone widens the newest done set", (t) => {
  const dir = root(t);
  run(dir, "done-a", { daysAgo: 50 });
  run(dir, "done-b", { daysAgo: 40 });
  run(dir, "done-c", { daysAgo: 1 });

  const one = planHistory(dir, { now: NOW, policy: { ...POLICY, keepDone: 1 } });
  assert.deepEqual(one.actions.map((entry) => entry.run).sort(), ["done-a", "done-b"]);

  const two = planHistory(dir, { now: NOW, policy: { ...POLICY, keepDone: 2 } });
  assert.deepEqual(two.actions.map((entry) => entry.run), ["done-a"]);
  assert.equal(two.protected.some((entry) => entry.run === "done-b" && entry.reason === "kept done"), true);
});

test("history apply: removes an aged run and records the reason and files", (t) => {
  const dir = root(t);
  const latest = run(dir, "latest", { daysAgo: 1 });
  const aged = run(dir, "aged", { daysAgo: 45, checks: true, events: 2 });
  assert.ok(fs.statSync(path.join(aged, "events.jsonl")).size > 0);

  const applied = applyHistory(dir, { now: NOW, policy: POLICY, apply: true });
  assert.equal(applied.applied, true);
  assert.equal(applied.dryRun, false);
  assert.deepEqual(applied.outcomes.map((entry) => entry.status), ["applied"]);
  assert.equal(fs.existsSync(aged), false);
  assert.equal(fs.existsSync(latest), true);

  const record = readHistoryRecord(dir);
  assert.equal(record.length, 1);
  assert.equal(record[0].action, "remove");
  assert.equal(record[0].run, "aged");
  assert.match(record[0].reason, /older than the 30-day limit/);
  assert.equal(record[0].added.length, 0);
  assert.ok(record[0].bytes > 0);
  assert.ok(record[0].removed.includes("contract.json"));
  assert.ok(record[0].removed.includes("result.json"));
  assert.ok(record[0].removed.includes("events.jsonl"));
  assert.ok(record[0].removed.includes("checks.json"));
  assert.equal(record[0].finishedAt, at(45));

  const after = scanHistory(dir, { now: NOW, policy: POLICY });
  assert.equal(after.totals.runs, 1);
  assert.equal(applied.record.recorded, 1);
});

test("history apply: a current or unfinished run is never touched", (t) => {
  const dir = root(t);
  const latest = run(dir, "latest", { daysAgo: 1 });
  const current = run(dir, "current-old", { daysAgo: 400, current: true });
  const unfinished = run(dir, "unfinished-old", { daysAgo: 400, finished: false });

  const plan = planHistory(dir, { now: NOW, policy: POLICY });
  assert.deepEqual(plan.actions, []);
  assert.equal(plan.protected.some((entry) => entry.run === "current-old" && entry.reason === "current"), true);
  assert.equal(
    plan.protected.some((entry) => entry.run === "unfinished-old" && entry.reason === "unfinished"),
    true,
  );

  const applied = applyHistory(dir, { now: NOW, policy: POLICY, apply: true });
  assert.equal(applied.applied, true);
  assert.deepEqual(applied.outcomes, []);
  assert.equal(fs.existsSync(latest), true);
  assert.equal(fs.existsSync(current), true);
  assert.equal(fs.existsSync(unfinished), true);
  assert.equal(readHistoryRecord(dir).length, 0);
});

test("history apply: a planned run that becomes current after planning is skipped", (t) => {
  const dir = root(t);
  const latest = run(dir, "latest", { daysAgo: 1 });
  const aged = run(dir, "aged", { daysAgo: 45 });

  const plan = planHistory(dir, { now: NOW, policy: POLICY });
  assert.deepEqual(plan.actions.map((entry) => entry.run), ["aged"]);

  // A session points `current` at the planned run between planning and acting.
  // The plan was true when it was made; apply must not treat it as permission.
  fs.writeFileSync(path.join(dir, ".ratchet", "current"), "aged\n");

  const applied = applyPlan(dir, plan, { apply: true });
  assert.equal(applied.applied, true);
  assert.deepEqual(applied.outcomes.map((entry) => entry.status), ["skipped"]);
  assert.equal(applied.outcomes[0].run, "aged");
  assert.match(applied.outcomes[0].reason, /^protected: current/);
  assert.equal(fs.existsSync(aged), true);
  assert.equal(fs.existsSync(latest), true);
  assert.deepEqual(readHistoryRecord(dir), []);
  // The action ran under the state lock and released it.
  assert.equal(fs.existsSync(path.join(dir, ".ratchet", "state.lock")), false);

  // Planning itself never wrote, and the stale plan still reads as it was.
  assert.deepEqual(plan.actions.map((entry) => entry.run), ["aged"]);
});

test("history apply: a planned run that becomes unfinished after planning is skipped", (t) => {
  const dir = root(t);
  run(dir, "latest", { daysAgo: 1 });
  const aged = run(dir, "aged", { daysAgo: 45 });

  const plan = planHistory(dir, { now: NOW, policy: POLICY });
  assert.deepEqual(plan.actions.map((entry) => entry.run), ["aged"]);

  // The run stops being finished between planning and acting.
  fs.rmSync(path.join(aged, "result.json"));

  const applied = applyPlan(dir, plan, { apply: true });
  assert.equal(applied.outcomes[0].status, "skipped");
  assert.match(applied.outcomes[0].reason, /^protected: unfinished/);
  assert.equal(fs.existsSync(path.join(aged, "contract.json")), true);
  assert.deepEqual(readHistoryRecord(dir), []);
});

test("history apply: protection is re-ranked at act time, not replayed from the plan", (t) => {
  const dir = root(t);
  const latest = run(dir, "latest", { daysAgo: 1 });
  const aged = run(dir, "aged", { daysAgo: 45 });

  const plan = planHistory(dir, { now: NOW, policy: POLICY });
  assert.deepEqual(plan.actions.map((entry) => entry.run), ["aged"]);
  assert.equal(plan.protected.some((entry) => entry.run === "latest" && entry.reason === "latest done"), true);

  // The newest done run disappears between planning and acting, so `aged` is
  // now the newest done run and the rank rule protects it.
  fs.rmSync(latest, { recursive: true, force: true });

  const applied = applyPlan(dir, plan, { apply: true });
  assert.equal(applied.outcomes[0].status, "skipped");
  assert.match(applied.outcomes[0].reason, /^protected: latest done/);
  assert.equal(fs.existsSync(aged), true);
  assert.deepEqual(readHistoryRecord(dir), []);
});

test("history: size pressure compacts the oldest finished run and never deletes it", (t) => {
  const dir = root(t);
  run(dir, "latest", { daysAgo: 1, events: 100 });
  run(dir, "middle", { daysAgo: 10, events: 1500 });
  const oldest = run(dir, "oldest", { daysAgo: 20, events: 1500, checks: true });

  const before = scanHistory(dir, { now: NOW, policy: POLICY });
  const oldestEvents = fs.statSync(path.join(oldest, "events.jsonl")).size;
  const policy = { ...POLICY, maxAgeDays: null, maxBytes: before.totals.finishedBytes - oldestEvents + 1024 };

  const plan = planHistory(dir, { now: NOW, policy });
  assert.deepEqual(plan.actions.map((entry) => entry.run), ["oldest"]);
  assert.equal(plan.actions[0].action, "compact");
  assert.deepEqual(plan.actions[0].removed, ["events.jsonl"]);
  assert.deepEqual(plan.actions[0].added, ["compact.json"]);
  assert.match(plan.actions[0].reason, /over the/);
  assert.equal(plan.budget.overBudget, false);

  const applied = applyHistory(dir, { now: NOW, policy, apply: true });
  assert.equal(applied.applied, true);
  assert.equal(fs.existsSync(oldest), true);
  assert.equal(fs.existsSync(path.join(oldest, "events.jsonl")), false);
  assert.equal(fs.existsSync(path.join(oldest, "contract.json")), true);
  assert.equal(fs.existsSync(path.join(oldest, "result.json")), true);
  assert.equal(fs.existsSync(path.join(oldest, "checks.json")), true);
  assert.equal(fs.existsSync(path.join(dir, ".ratchet", "runs", "middle", "events.jsonl")), true);
  assert.equal(fs.existsSync(path.join(dir, ".ratchet", "runs", "latest", "events.jsonl")), true);

  const compacted = JSON.parse(fs.readFileSync(path.join(oldest, "compact.json"), "utf8"));
  assert.equal(compacted.version, 1);
  assert.equal(compacted.run, "oldest");
  assert.equal(compacted.events.total, 1500);
  assert.equal(compacted.events.parsed, 1500);
  assert.equal(compacted.events.unparsed, 0);
  assert.equal(compacted.events.allow, 1500);
  assert.deepEqual(compacted.removed, [{ path: "events.jsonl", bytes: oldestEvents }]);

  const record = readHistoryRecord(dir);
  assert.equal(record.length, 1);
  assert.equal(record[0].action, "compact");
  assert.equal(record[0].run, "oldest");
  assert.deepEqual(record[0].removed, ["events.jsonl"]);
  assert.deepEqual(record[0].added, ["compact.json"]);
  assert.ok(record[0].bytes > 0);

  const after = scanHistory(dir, { now: NOW, policy });
  assert.equal(after.totals.compacted, 1);
  assert.deepEqual(planHistory(dir, { now: NOW, policy }).actions, []);
});

test("history: an over-budget store reports the residual and still deletes nothing", (t) => {
  const dir = root(t);
  const latest = run(dir, "latest", { daysAgo: 1, events: 100 });
  const plan = planHistory(dir, { now: NOW, policy: { ...POLICY, maxAgeDays: null, maxBytes: 1 } });

  assert.deepEqual(plan.actions, []);
  assert.equal(plan.budget.overBudget, true);
  assert.ok(plan.budget.residualBytes > 0);
  assert.equal(plan.protected.some((entry) => entry.run === "latest" && entry.reason === "latest done"), true);

  applyHistory(dir, { now: NOW, policy: { ...POLICY, maxAgeDays: null, maxBytes: 1 }, apply: true });
  assert.equal(fs.existsSync(path.join(latest, "events.jsonl")), true);
  assert.equal(fs.existsSync(path.join(latest, "compact.json")), false);
});

test("history apply: a forged plan cannot remove a run the age limit still keeps", (t) => {
  const dir = root(t);
  const anchor = run(dir, "anchor", { daysAgo: 1 });
  const young = run(dir, "young", { daysAgo: 2 });

  // `plannedAt` is caller data, not the store. Here it claims 1970, which would
  // make every run ancient if apply measured age against the plan instead of
  // the moment it acts.
  const forged = {
    plannedAt: "1970-01-01T00:00:00.000Z",
    policy: POLICY,
    actions: [{ run: "young", action: "remove", reason: "forged", bytes: 0, removed: [], finishedAt: at(2) }],
  };

  const applied = applyPlan(dir, forged, { apply: true, now: NOW });
  assert.equal(applied.outcomes.length, 1);
  assert.equal(applied.outcomes[0].status, "skipped");
  assert.match(applied.outcomes[0].reason, /^age: finished 2\.0 day\(s\) ago, within the 30-day limit$/);
  assert.equal(fs.existsSync(young), true);
  assert.equal(fs.existsSync(anchor), true);
  assert.deepEqual(readHistoryRecord(dir), []);
});

test("history apply: a forged plan cannot remove anything when no age limit is set", (t) => {
  const dir = root(t);
  run(dir, "anchor", { daysAgo: 1 });
  const aged = run(dir, "aged", { daysAgo: 400 });

  const forged = {
    plannedAt: at(0),
    policy: { ...POLICY, maxAgeDays: null },
    actions: [{ run: "aged", action: "remove", reason: "forged", bytes: 0, removed: [] }],
  };

  const applied = applyPlan(dir, forged, { apply: true, now: NOW });
  assert.equal(applied.outcomes[0].status, "skipped");
  assert.match(applied.outcomes[0].reason, /^age: no age limit is set$/);
  assert.equal(fs.existsSync(aged), true);
  assert.deepEqual(readHistoryRecord(dir), []);
});

test("history apply: a forged plan cannot compact while the store is inside the byte budget", (t) => {
  const dir = root(t);
  const big = run(dir, "big", { daysAgo: 2, events: 400 });
  run(dir, "anchor", { daysAgo: 1 });

  const forged = {
    plannedAt: at(0),
    policy: { ...POLICY, maxAgeDays: null, maxBytes: 10 * 1024 * 1024 },
    actions: [{ run: "big", action: "compact", reason: "forged", bytes: 1, removed: ["events.jsonl"] }],
  };

  const applied = applyPlan(dir, forged, { apply: true, now: NOW });
  assert.equal(applied.outcomes[0].status, "skipped");
  assert.match(applied.outcomes[0].reason, /^size: finished history is .*, within the .* limit$/);
  assert.equal(fs.existsSync(path.join(big, "events.jsonl")), true);
  assert.equal(fs.existsSync(path.join(big, "compact.json")), false);
  assert.deepEqual(readHistoryRecord(dir), []);
});

test("history apply: a forged plan cannot compact a newer run while an older one can give", (t) => {
  const dir = root(t);
  const older = run(dir, "older", { daysAgo: 20, events: 300 });
  const newer = run(dir, "newer", { daysAgo: 2, events: 300 });
  run(dir, "anchor", { daysAgo: 1 });

  const forged = {
    plannedAt: at(0),
    policy: { ...POLICY, maxAgeDays: null, maxBytes: 1 },
    actions: [{ run: "newer", action: "compact", reason: "forged", bytes: 1, removed: ["events.jsonl"] }],
  };

  const applied = applyPlan(dir, forged, { apply: true, now: NOW });
  assert.equal(applied.outcomes[0].status, "skipped");
  assert.equal(applied.outcomes[0].reason, "size: older is older and still compactable");
  assert.equal(fs.existsSync(path.join(newer, "events.jsonl")), true);
  assert.equal(fs.existsSync(path.join(older, "events.jsonl")), true);
  assert.deepEqual(readHistoryRecord(dir), []);
});

test("history apply: an entry outside the plan vocabulary is skipped, not guessed", (t) => {
  const dir = root(t);
  const target = run(dir, "target", { daysAgo: 2, events: 100 });
  run(dir, "anchor", { daysAgo: 1 });

  const forged = {
    plannedAt: at(0),
    policy: { ...POLICY, maxAgeDays: null, maxBytes: 1 },
    actions: [null, { run: "target", action: "trash" }],
  };

  const applied = applyPlan(dir, forged, { apply: true, now: NOW });
  assert.deepEqual(applied.outcomes.map((entry) => entry.status), ["skipped", "skipped"]);
  assert.match(applied.outcomes[0].reason, /^not a plan action$/);
  assert.match(applied.outcomes[1].reason, /^unknown action: trash$/);
  assert.equal(fs.existsSync(path.join(target, "events.jsonl")), true);
  assert.equal(fs.existsSync(path.join(target, "compact.json")), false);
});

test("history apply: one plan can compact two runs, each rechecked against the budget", (t) => {
  const dir = root(t);
  run(dir, "latest", { daysAgo: 1, events: 100 });
  const middle = run(dir, "middle", { daysAgo: 10, events: 1500 });
  const oldest = run(dir, "oldest", { daysAgo: 20, events: 1500 });

  const before = scanHistory(dir, { now: NOW, policy: POLICY });
  const oldestEvents = fs.statSync(path.join(oldest, "events.jsonl")).size;
  const policy = {
    ...POLICY,
    maxAgeDays: null,
    maxBytes: before.totals.finishedBytes - oldestEvents - 1024,
  };

  const plan = planHistory(dir, { now: NOW, policy });
  assert.deepEqual(plan.actions.map((entry) => entry.run), ["oldest", "middle"]);

  const applied = applyPlan(dir, plan, { apply: true, now: NOW });
  assert.deepEqual(applied.outcomes.map((entry) => entry.status), ["applied", "applied"]);
  assert.equal(fs.existsSync(path.join(oldest, "compact.json")), true);
  assert.equal(fs.existsSync(path.join(middle, "compact.json")), true);
  assert.equal(readHistoryRecord(dir).length, 2);
});

test("history: unknown entries are ignored and invalid policy values are refused", (t) => {
  const dir = root(t);
  const notes = path.join(dir, ".ratchet", "runs", "notes");
  fs.mkdirSync(notes, { recursive: true });
  fs.writeFileSync(path.join(notes, "readme.txt"), "not a run\n");

  const scan = scanHistory(dir, { now: NOW, policy: POLICY });
  assert.equal(scan.totals.runs, 0);
  assert.deepEqual(scan.runs, []);

  assert.throws(() => planHistory(dir, { now: NOW, policy: { maxAgeDays: -1 } }), /maxAgeDays/);
  assert.throws(() => planHistory(dir, { now: NOW, policy: { keepDone: 0 } }), /keepDone/);
  assert.throws(() => scanHistory(dir, { now: "not a date" }), /now/);
});

import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawn } from "node:child_process";

import { BIN, runNode, tempRepo } from "./helpers.mjs";

const VERIFY = 'node -e "process.exit(0)"';

function ratchet(cwd, args, env = process.env, input = undefined) {
  return runNode([BIN, ...args], { cwd, env, input });
}

function startArgs({ goal, session = null, role = "coder", extra = [] }) {
  return [
    "task", "start",
    "--role", role,
    "--goal", goal,
    "--scope", "src/**",
    "--verify", VERIFY,
    ...(session ? ["--session", session] : []),
    ...extra,
  ];
}

function start(dir, { goal, session = null, role = "coder", extra = [], env = process.env }) {
  return ratchet(dir, startArgs({ goal, session, role, extra }), env);
}

/** The async twin of `start`, so eight calls really overlap. */
function startAsync(dir, options) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [BIN, ...startArgs(options)], { cwd: dir, env: process.env });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (chunk) => (stdout += chunk));
    child.stderr.on("data", (chunk) => (stderr += chunk));
    child.on("error", reject);
    child.on("close", (status) => resolve({ status, stdout, stderr }));
  });
}

function current(dir) {
  const file = path.join(dir, ".ratchet", "current");
  return fs.existsSync(file) ? fs.readFileSync(file, "utf8").trim() : null;
}

function runIds(dir) {
  return fs.readdirSync(path.join(dir, ".ratchet", "runs")).sort();
}

function resultFile(dir, id) {
  return path.join(dir, ".ratchet", "runs", id, "result.json");
}

function startOk(dir, options) {
  const result = start(dir, options);
  assert.equal(result.status, 0, result.stderr);
  return result;
}

/** Start any role, including deploy (which takes no scope) and readers. */
function startWith(dir, { goal, session = null, role = "coder", readOnly = false }) {
  return ratchet(dir, [
    "task", "start",
    "--role", role,
    "--goal", goal,
    ...(role === "deploy" ? [] : ["--scope", "src/**"]),
    "--verify", VERIFY,
    ...(readOnly ? ["--read-only"] : []),
    ...(session ? ["--session", session] : []),
  ]);
}

test("one writer: a repo root refuses a second writer before touching state", (t) => {
  const dir = tempRepo(t, "ratchet-one-writer-", { name: "one-writer", private: true });
  assert.equal(ratchet(dir, ["init"]).status, 0);
  startOk(dir, { goal: "writer a", session: "s-a" });
  const idA = current(dir);
  const idsBefore = runIds(dir);
  const pointerBefore = fs.readFileSync(path.join(dir, ".ratchet", "current"), "utf8");

  const second = start(dir, { goal: "writer b", session: "s-b" });
  assert.equal(second.status, 1);
  assert.match(second.stderr, new RegExp(`REFUSED: ${idA} is already writing in this checkout`));
  assert.match(second.stderr, /one shared index and staging area/);
  assert.match(second.stderr, /git worktree add/);
  // The refusal names a concrete sibling path, not just "use a worktree".
  assert.ok(second.stderr.includes(`${path.basename(dir)}-s-a`), second.stderr);
  assert.ok(second.stderr.includes(`ratchet abandon --run ${idA}`), second.stderr);

  // Nothing was staged for the refused writer: no run dir, no pointer move,
  // and the live contract was not abandoned.
  assert.deepEqual(runIds(dir), idsBefore);
  assert.equal(fs.readFileSync(path.join(dir, ".ratchet", "current"), "utf8"), pointerBefore);
  assert.equal(fs.existsSync(resultFile(dir, idA)), false);

  // --force from another session must refuse before abandoning the live run.
  const forced = start(dir, { goal: "writer forced", session: "s-c", extra: ["--force"] });
  assert.equal(forced.status, 1);
  assert.match(forced.stderr, new RegExp(`REFUSED: ${idA} is already writing`));
  assert.deepEqual(runIds(dir), idsBefore);
  assert.equal(fs.existsSync(resultFile(dir, idA)), false);

  // A reader does not claim the staging area, so it may join the writer.
  const reader = startOk(dir, { goal: "reader", session: "s-read", role: "reviewer", extra: ["--read-only"] });
  const idRead = reader.stdout.match(/^run:\s+(\S+)$/m)?.[1];
  assert.ok(idRead);

  const status = ratchet(dir, ["status"]);
  assert.equal(status.status, 0, status.stderr);
  assert.match(status.stdout, /live: 2 contract\(s\) in this checkout/);
  assert.match(status.stdout, new RegExp(idA));
  assert.match(status.stdout, new RegExp(idRead));
});

test("one writer: a manual writer blocks a session writer and names the worktree", (t) => {
  const dir = tempRepo(t, "ratchet-one-writer-", { name: "one-writer", private: true });
  assert.equal(ratchet(dir, ["init"]).status, 0);
  startOk(dir, { goal: "manual writer" });
  const id = current(dir);

  const session = start(dir, { goal: "session writer", session: "s-late" });
  assert.equal(session.status, 1);
  assert.match(session.stderr, new RegExp(`REFUSED: ${id} is already writing`));
  assert.match(session.stderr, /git worktree add/);
  assert.equal(fs.existsSync(resultFile(dir, id)), false);
});

test("one writer: two read-only contracts coexist without a writer", (t) => {
  const dir = tempRepo(t, "ratchet-one-writer-", { name: "one-writer", private: true });
  assert.equal(ratchet(dir, ["init"]).status, 0);
  const first = startOk(dir, { goal: "reader a", session: "r-a", role: "reviewer", extra: ["--read-only"] });
  const second = startOk(dir, { goal: "reader b", session: "r-b", role: "reviewer", extra: ["--read-only"] });
  const idA = first.stdout.match(/^run:\s+(\S+)$/m)?.[1];
  const idB = second.stdout.match(/^run:\s+(\S+)$/m)?.[1];
  assert.ok(idA && idB);

  const status = ratchet(dir, ["status"]);
  assert.equal(status.status, 0, status.stderr);
  assert.match(status.stdout, /live: 2 contract\(s\) in this checkout/);
  assert.match(status.stdout, new RegExp(idA));
  assert.match(status.stdout, new RegExp(idB));
});

test("one writer: --force still replaces the caller's own writer", (t) => {
  const dir = tempRepo(t, "ratchet-one-writer-", { name: "one-writer", private: true });
  assert.equal(ratchet(dir, ["init"]).status, 0);
  startOk(dir, { goal: "first", session: "s-own" });
  const firstId = current(dir);

  const replaced = startOk(dir, { goal: "second", session: "s-own", extra: ["--force"] });
  const secondId = current(dir);
  assert.notEqual(secondId, firstId);
  assert.match(replaced.stdout, new RegExp(`superseded: ${firstId}`));
  assert.equal(JSON.parse(fs.readFileSync(resultFile(dir, firstId), "utf8")).verdict, "abandoned");
  assert.equal(fs.existsSync(resultFile(dir, secondId)), false);
});

test("one writer: eight concurrent starts leave exactly one writer", { timeout: 60000 }, async (t) => {
  const dir = tempRepo(t, "ratchet-one-writer-", { name: "one-writer", private: true });
  assert.equal(ratchet(dir, ["init"]).status, 0);

  const results = await Promise.all(
    Array.from({ length: 8 }, (_, index) =>
      startAsync(dir, { goal: `race ${index}`, session: `race-${index}` }),
    ),
  );

  const winners = results.filter((result) => result.status === 0);
  assert.equal(
    winners.length,
    1,
    results.map((result) => `${result.status}: ${result.stderr}`).join("\n---\n"),
  );
  const winnerId = winners[0].stdout.match(/^run:\s+(\S+)$/m)?.[1];
  assert.ok(winnerId, winners[0].stdout);
  for (const loser of results.filter((result) => result.status !== 0)) {
    assert.match(loser.stderr, /already writing in this checkout/);
    assert.match(loser.stderr, /git worktree add/);
  }

  assert.deepEqual(runIds(dir), [winnerId]);
  assert.equal(current(dir), winnerId);
  // A leaked lock would serialize or refuse the next start; it must be gone.
  assert.equal(fs.existsSync(path.join(dir, ".ratchet", "state.lock")), false);
});

test("one writer: a prompt cannot create a writer beside a live one", (t) => {
  const dir = tempRepo(t, "ratchet-one-writer-", { name: "one-writer", private: true });
  assert.equal(ratchet(dir, ["init"]).status, 0);
  startOk(dir, { goal: "live writer", session: "s-live" });
  const id = current(dir);

  const hook = ratchet(
    dir,
    ["hook"],
    process.env,
    JSON.stringify({
      type: "prompt.submit",
      harness: "test",
      session_id: "s-prompt",
      prompt: "write more",
      cwd: dir,
    }),
  );
  assert.equal(hook.status, 0, hook.stderr);
  const decision = JSON.parse(hook.stdout);
  assert.equal(decision.created, false);
  assert.equal(decision.run, null);
  assert.match(decision.context, new RegExp(`REFUSED: ${id} is already writing`));
  assert.match(decision.context, /ratchet task bind --session s-prompt/);

  assert.deepEqual(runIds(dir), [id]);
  assert.equal(current(dir), id);
});

test("one writer: a user root keeps manual and session writers coexisting", (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "ratchet-one-writer-home-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const env = { ...process.env, HOME: root, USERPROFILE: root };
  assert.equal(ratchet(root, ["init"], env).status, 0);

  const manual = start(root, { goal: "manual notes", env });
  assert.equal(manual.status, 0, manual.stderr);
  const manualId = current(root);

  const session = start(root, { goal: "session docs", session: "s-user", env });
  assert.equal(session.status, 0, session.stderr);
  // The session contract must not steal the CLI fallback from the manual one.
  assert.equal(current(root), manualId);

  const status = ratchet(root, ["status", "--session", "s-user"], env);
  assert.equal(status.status, 0, status.stderr);
  assert.match(status.stdout, /live: 2 contract\(s\) in this user root/);
  assert.match(status.stdout, /user root; contracts fence their own scope/);
});

test("one writer: a session cannot close, amend, rescope, or abandon a manual contract", (t) => {
  const dir = tempRepo(t, "ratchet-one-writer-", { name: "one-writer", private: true });
  assert.equal(ratchet(dir, ["init"]).status, 0);
  startOk(dir, { goal: "manual owner" });
  const id = current(dir);
  assert.ok(id);

  const attempts = [
    ["done", "--session", "s-drift"],
    ["amend", "--session", "s-drift", "--reason", "not the session's"],
    ["task", "rescope", "--session", "s-drift", "--add", "src/**", "--reason", "not the session's"],
    ["abandon", "--session", "s-drift", "--reason", "not the session's"],
  ];
  for (const args of attempts) {
    const refused = ratchet(dir, args);
    assert.equal(refused.status, 1, `${args.join(" ")}\n${refused.stdout}${refused.stderr}`);
    assert.match(refused.stderr, /manual contract/);
    assert.match(refused.stderr, /without --session/);
  }

  // Nothing the session asked for happened: the run is still live and unsigned.
  assert.equal(current(dir), id);
  assert.equal(fs.existsSync(resultFile(dir, id)), false);
  assert.equal(ratchet(dir, ["check"]).status, 0);
  const done = ratchet(dir, ["done"]);
  assert.equal(done.status, 0, done.stderr);
});

test("one writer: a reader or deploy joins a writer across the manual boundary", (t) => {
  const cases = [
    {
      label: "manual writer, session reader",
      first: { session: null, role: "coder" },
      second: { session: "s-reader", role: "reviewer", readOnly: true },
    },
    {
      label: "manual writer, session deploy",
      first: { session: null, role: "coder" },
      second: { session: "s-deploy", role: "deploy" },
    },
    {
      label: "session writer, manual reader",
      first: { session: "s-writer", role: "coder" },
      second: { session: null, role: "reviewer", readOnly: true },
    },
    {
      label: "session writer, manual deploy",
      first: { session: "s-writer", role: "coder" },
      second: { session: null, role: "deploy" },
    },
  ];

  for (const [index, entry] of cases.entries()) {
    const dir = tempRepo(t, "ratchet-one-writer-", { name: `coexist-${index}`, private: true });
    assert.equal(ratchet(dir, ["init"]).status, 0);
    const first = startWith(dir, { ...entry.first, goal: `first ${index}` });
    assert.equal(first.status, 0, `${entry.label} first:\n${first.stderr}`);
    const firstId = current(dir);

    const second = startWith(dir, { ...entry.second, goal: `second ${index}` });
    assert.equal(second.status, 0, `${entry.label} second:\n${second.stderr}`);

    // A session contract never takes the CLI fallback from the manual run.
    if (!entry.first.session) assert.equal(current(dir), firstId, entry.label);
  }
});

test("one writer: a session mutation does not take the manual pointer", (t) => {
  const dir = tempRepo(t, "ratchet-one-writer-", { name: "one-writer", private: true });
  assert.equal(ratchet(dir, ["init"]).status, 0);
  startOk(dir, { goal: "manual reader", role: "reviewer", extra: ["--read-only"] });
  const manualId = current(dir);

  startOk(dir, { goal: "session writer", session: "s-w" });
  assert.equal(current(dir), manualId);

  const rescope = ratchet(dir, [
    "task", "rescope", "--session", "s-w", "--add", "lib/**", "--reason", "probe",
  ]);
  assert.equal(rescope.status, 0, rescope.stderr);
  assert.equal(current(dir), manualId);
});

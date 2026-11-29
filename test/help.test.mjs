import test from "node:test";
import assert from "node:assert/strict";
import os from "node:os";

import { BIN, runNode } from "./helpers.mjs";

function help(args) {
  return runNode([BIN, ...args], { cwd: os.tmpdir() });
}

test("help: no topic still prints the full command list", () => {
  const result = help(["help"]);
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /usage:/);
  assert.match(result.stdout, /ratchet task start/);
  assert.match(result.stdout, /ratchet status/);
  assert.match(result.stdout, /ratchet install/);
  assert.match(result.stdout, /ratchet merge/);
  assert.match(result.stdout, /ratchet review/);
  assert.match(result.stdout, /ratchet history/);
  assert.match(result.stdout, /ratchet update/);
});

test("help: task start --help answers that subcommand only", () => {
  const result = help(["task", "start", "--help"]);
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /ratchet task start -/);
  assert.match(result.stdout, /--goal/);
  assert.match(result.stdout, /--scope/);
  assert.match(result.stdout, /--verify/);
  assert.match(result.stdout, /one writer contract at a time/);
  assert.doesNotMatch(result.stdout, /ratchet install/);
});

test("help: the help command matches the flag form for a subcommand", () => {
  const byTopic = help(["help", "task", "start"]);
  const byFlag = help(["task", "start", "--help"]);
  assert.equal(byTopic.status, 0, byTopic.stderr);
  assert.equal(byTopic.stdout, byFlag.stdout);
});

test("help: status help names its session flag and the resume facts", () => {
  const result = help(["help", "status"]);
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /ratchet status -/);
  assert.match(result.stdout, /--session/);
  assert.match(result.stdout, /remaining budget/);
  assert.match(result.stdout, /stranded run id/);
  assert.doesNotMatch(result.stdout, /ratchet task start/);
});

test("help: a task group lists the subcommands", () => {
  const result = help(["help", "task"]);
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /ratchet task <start\|status\|bind\|escalate\|rescope>/);
  assert.match(result.stdout, /task start/);
  assert.match(result.stdout, /task status/);
  assert.match(result.stdout, /task bind/);
});

test("help: a bare task subcommand resolves to its topic", () => {
  const alias = help(["help", "start"]);
  const topic = help(["help", "task", "start"]);
  assert.equal(alias.status, 0, alias.stderr);
  assert.equal(alias.stdout, topic.stdout);
});

test("help: an unknown topic refuses and points at the general list", () => {
  const result = help(["help", "no-such-command"]);
  assert.equal(result.status, 1);
  assert.match(result.stderr, /unknown help topic: no-such-command/);
  assert.match(result.stderr, /ratchet help/);
});

test("help: merge, review, history, and update name their flags", () => {
  const topics = [
    ["merge", [/--branch/, /--review-by/, /--verdict/, /--dry-run/]],
    ["review", [/--work/, /--reviewer/, /--verdict/, /--reason/, /--overwrite/]],
    ["history", [/--apply/, /--max-age-days/, /--max-bytes/, /--keep-done/]],
    ["update", [/--dry-run/, /--force/]],
  ];
  for (const [topic, flags] of topics) {
    const result = help(["help", topic]);
    assert.equal(result.status, 0, `${topic}: ${result.stderr}`);
    assert.match(result.stdout, new RegExp(`ratchet ${topic} -`));
    for (const flag of flags) assert.match(result.stdout, flag, `${topic} should name ${flag}`);
  }
});

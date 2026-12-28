import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { createContract, defaultConfig, saveConfig, saveContract } from "../lib/contract.mjs";
import { decide, isScratchPath, loadState, record } from "../lib/decide.mjs";
import { readJsonl } from "../lib/fsx.mjs";
import { BIN, linkDir, outsideDir, symlinkSkip, tempRepo } from "./helpers.mjs";

const LINK_SKIP = symlinkSkip("decide needs a directory link");

/** Denial text uses forward slashes; compare paths on any platform. */
function slashes(text) {
  return String(text).replaceAll("\\", "/");
}

function emptyRepo(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "ratchet-decide-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  return root;
}

function repo(t, opts = {}) {
  const root = emptyRepo(t);
  const contract = createContract(root, {
    goal: "unit test",
    role: "coder",
    scope: ["src/**"],
    deny: [".env"],
    maxFiles: 2,
    maxWrites: 2,
    ...opts,
  });
  saveContract(root, contract);
  return { root, contract };
}

const event = (tool, input, cwd) => ({ tool, input, cwd });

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
  assert.doesNotMatch(fix, /<[^>]*>|\.\.\./, `the fix still carries a placeholder: ${fix}`);
  return fix;
}

test("decide: reads are allowed without a contract", (t) => {
  const root = emptyRepo(t);
  const decision = decide(root, event("read", { path: "src/a.ts" }));
  assert.equal(decision.allow, true);
});

test("decide: writes are denied without a contract", (t) => {
  const root = emptyRepo(t);
  const decision = decide(root, event("write", { path: "src/a.ts" }));
  assert.equal(decision.allow, false);
  assert.match(decision.reason, /No active task contract/);
});

test("decide: read-only bash is allowed without a contract", (t) => {
  const root = emptyRepo(t);
  const decision = decide(root, event("bash", { command: "git status --porcelain" }));
  assert.equal(decision.allow, true);
  assert.equal(decision.op, "read");
});

test("decide: mutating bash is denied without a contract", (t) => {
  const root = emptyRepo(t);
  const decision = decide(root, event("bash", { command: "rm -rf src" }));
  assert.equal(decision.allow, false);
  assert.match(decision.reason, /No active task contract/);
});

test("decide: ratchet task start is allowed without a contract", (t) => {
  const root = emptyRepo(t);
  const decision = decide(root, event("bash", { command: 'cd repo && ratchet task start --goal "y"' }));
  assert.equal(decision.allow, true);
  assert.match(decision.reason, /contract bootstrap/);
});

test("decide: an inline payload is denied even when it names an in-scope path", (t) => {
  const { root } = repo(t);
  const command = "bash <<'EOF'\necho x > src/a.ts\nEOF";
  const decision = decide(root, event("bash", { command }));
  assert.equal(decision.allow, false);
  assert.match(decision.reason, /Inline interpreter code/);
});

test("decide: temp paths outside the repo are allowed", (t) => {
  const { root } = repo(t);
  const file = path.join(os.tmpdir(), `ratchet-temp-${process.pid}.txt`);
  const decision = decide(root, event("write", { path: file }));
  assert.equal(decision.allow, true);
  assert.match(decision.reason ?? "", /temp file/);
});

test("decide: temp writes are allowed with no contract", (t) => {
  const root = emptyRepo(t);
  const bash = decide(root, event("bash", { command: "rm -rf ratchet-probe", workdir: os.tmpdir() }));
  assert.equal(bash.allow, true);
  assert.match(bash.reason, /temp/);

  const write = decide(root, event("write", { path: path.join(os.tmpdir(), "ratchet-probe.txt") }));
  assert.equal(write.allow, true);

  const outside = decide(root, event("bash", { command: "rm -rf ~/ratchet-probe" }));
  assert.equal(outside.allow, false);
});

test("decide: scratch files do not consume the file budget", (t) => {
  const { root } = repo(t, { maxFiles: 1 });
  const real = decide(root, event("write", { path: "src/a.ts" }));
  assert.equal(real.allow, true);
  record(root, { ...event("write", { path: "src/a.ts" }), harness: "test" }, real);

  for (let i = 0; i < 5; i++) {
    const scratch = decide(root, event("write", { path: `src/tmp-${i}.mjs` }));
    assert.equal(scratch.allow, true, scratch.reason);
    record(root, { ...event("write", { path: `src/tmp-${i}.mjs` }), harness: "test" }, scratch);
  }

  const second = decide(root, event("write", { path: "src/b.ts" }));
  assert.equal(second.allow, false);
  assert.match(second.reason, /File budget exceeded/);
});

test("decide: bash-inferred paths do not consume the file budget", (t) => {
  const { root } = repo(t, { maxFiles: 1 });
  const real = decide(root, event("write", { path: "src/a.ts" }));
  assert.equal(real.allow, true);
  record(root, { ...event("write", { path: "src/a.ts" }), harness: "test" }, real);

  const bash = decide(root, event("bash", { command: "cp src/a.ts src/b.ts" }));
  assert.equal(bash.allow, true, bash.reason);
});

test("decide: an unresolved bash write still counts as a write", (t) => {
  const { root, contract } = repo(t);
  const decision = decide(root, event("bash", { command: "npm install" }));
  assert.equal(decision.allow, true);
  record(root, { ...event("bash", { command: "npm install" }), harness: "test" }, decision);
  const state = loadState(root, contract.id);
  assert.equal(state.writes, 1);
  assert.equal(state.files.size, 0);
});

test("decide: a force push is denied with an approval hint", (t) => {
  const { root } = repo(t);
  const decision = decide(root, event("bash", { command: "git push --force origin main" }));
  assert.equal(decision.allow, false);
  assert.match(decision.reason, /hard rule: force push/);
  assert.match(decision.reason, /ratchet approve --rule force-push/);
});

test("decide: an approved force push is allowed with the reason", (t) => {
  const { root, contract } = repo(t);
  contract.approvals = [{ rule: "force-push", reason: "fresh public history", at: new Date().toISOString() }];
  saveContract(root, contract);

  const decision = decide(root, event("bash", { command: "git push --force origin main" }));
  assert.equal(decision.allow, true);
  assert.match(decision.reason, /approved hard rule: force-push/);
});

test("decide: non-approvable hard rules stay denied", (t) => {
  const { root } = repo(t, {});
  const decision = decide(root, event("bash", { command: "sudo rm -rf /tmp/x" }));
  assert.equal(decision.allow, false);
  assert.doesNotMatch(decision.reason, /ratchet approve/);
});

test("decide: record keeps a decision made without a contract", (t) => {
  const root = emptyRepo(t);
  const input = { command: "rm -rf src" };
  const decision = decide(root, event("bash", input));
  record(root, { ...event("bash", input), harness: "test" }, decision);
  const rows = readJsonl(path.join(root, ".ratchet", "events.jsonl"));
  assert.equal(rows.length, 1);
  assert.equal(rows[0].decision, "deny");
});

test("decide: write inside scope is allowed", (t) => {
  const { root } = repo(t);
  const decision = decide(root, event("write", { path: "src/a.ts" }));
  assert.equal(decision.allow, true);
  assert.deepEqual(decision.paths, ["src/a.ts"]);
});

test("decide: write outside scope is denied", (t) => {
  const { root } = repo(t);
  const decision = decide(root, event("write", { path: "lib/a.ts" }));
  assert.equal(decision.allow, false);
  assert.match(decision.reason, /outside scope/);
});

test("decide: deny list wins over scope", (t) => {
  const { root } = repo(t, { deny: ["src/secret/**"] });
  const decision = decide(root, event("write", { path: "src/secret/a.ts" }));
  assert.equal(decision.allow, false);
  assert.match(decision.reason, /denied/);
});

test("decide: deny list matches case variants", (t) => {
  const root = emptyRepo(t);
  const contract = createContract(root, {
    goal: "case",
    role: "coder",
    scope: ["**"],
    deny: [".env", ".git/**"],
  });
  saveContract(root, contract);

  for (const target of [".ENV", ".Git/config"]) {
    const decision = decide(root, event("write", { path: target }));
    assert.equal(decision.allow, false, target);
    assert.match(decision.reason, /denied/, target);
  }
  assert.equal(decide(root, event("write", { path: "src/a.ts" })).allow, true);
});

test("decide: a symlink cannot escape to a non-temp path", { skip: LINK_SKIP }, (t) => {
  const { root } = repo(t);
  const outside = outsideDir(t, "decide-escape-");
  fs.mkdirSync(path.join(root, "src"), { recursive: true });
  linkDir(outside, path.join(root, "src", "out"));

  const decision = decide(root, event("write", { path: "src/out/hosts" }));
  assert.equal(decision.allow, false);
  assert.match(decision.reason, /outside scope/);
});

test("decide: a symlink inside the scope still works", { skip: LINK_SKIP }, (t) => {
  const { root } = repo(t);
  fs.mkdirSync(path.join(root, "src", "real"), { recursive: true });
  linkDir(path.join(root, "src", "real"), path.join(root, "src", "link"));

  const decision = decide(root, event("write", { path: "src/link/a.ts" }));
  assert.equal(decision.allow, true);
  assert.deepEqual(decision.paths, ["src/real/a.ts"]);
});

test("decide: each session uses its own scope", (t) => {
  const root = emptyRepo(t);
  const a = createContract(root, { goal: "session a", role: "coder", scope: ["src/**"] });
  a.session_id = "A";
  saveContract(root, a);
  const b = createContract(root, { goal: "session b", role: "coder", scope: ["lib/**"] });
  b.session_id = "B";
  saveContract(root, b);

  const write = (session_id, target) =>
    decide(root, { harness: "test", session_id, tool: "write", input: { path: target } });
  assert.equal(write("A", "src/a.ts").allow, true);
  assert.equal(write("A", "lib/a.ts").allow, false);
  assert.equal(write("B", "lib/a.ts").allow, true);
  assert.equal(write("B", "src/a.ts").allow, false);
});

test("decide: read-only contract blocks writes", (t) => {
  const { root } = repo(t, { readOnly: true });
  const decision = decide(root, event("write", { path: "src/a.ts" }));
  assert.equal(decision.allow, false);
  assert.match(decision.reason, /read-only/);
});

test("decide: write with no path is denied", (t) => {
  const { root } = repo(t);
  const decision = decide(root, event("write", { content: "x" }));
  assert.equal(decision.allow, false);
  assert.equal(decision.reason.split("\n")[0], "write tool: denied");
  assert.match(decision.reason, /trigger: none/);
  assert.match(decision.reason, /Cannot resolve a write target/);
});

test("decide: bash hard deny", (t) => {
  const { root } = repo(t);
  const decision = decide(root, event("bash", { command: "rm -rf /" }));
  assert.equal(decision.allow, false);
  assert.match(decision.reason, /hard rule/);
});

test("decide: bash redirect outside scope is denied", (t) => {
  const { root } = repo(t);
  const decision = decide(root, event("bash", { command: "echo x > lib/a.ts" }));
  assert.equal(decision.allow, false);
  assert.match(decision.reason, /outside scope/);
});

test("decide: unresolved bash mutation is allowed and marked", (t) => {
  const { root } = repo(t);
  const decision = decide(root, event("bash", { command: "npm install" }));
  assert.equal(decision.allow, true);
  assert.equal(decision.unresolved, true);
});

test("decide: inline interpreter writes are denied", (t) => {
  const { root } = repo(t);
  for (const command of [
    'python3 -c "import shutil; shutil.rmtree(\'src\')"',
    'node -e "require(\'fs\').writeFileSync(\'../outside.txt\', \'x\')"',
    'ruby -e "File.write(\'x\', \'y\')"',
    'perl -e "unlink q(x)"',
  ]) {
    const decision = decide(root, event("bash", { command }));
    assert.equal(decision.allow, false, command);
    assert.match(decision.reason, /Inline interpreter code/, command);
  }
});

test("decide: a script file inside the scope still runs", (t) => {
  const { root } = repo(t);
  const decision = decide(root, event("bash", { command: "python3 tools/build.py" }));
  assert.equal(decision.allow, true);
});

test("decide: skill gate denies source writes until the artifact exists", (t) => {
  const root = emptyRepo(t);
  const contract = createContract(root, {
    goal: "gate",
    role: "coder",
    scope: ["src/**", ".ratchet/plan.md"],
    gates: [{ artifact: ".ratchet/plan.md", before: ["src/**"], message: "write the plan first" }],
  });
  saveContract(root, contract);

  const denied = decide(root, event("write", { path: "src/a.ts" }));
  assert.equal(denied.allow, false);
  assert.match(denied.reason, /write the plan first/);

  const artifact = decide(root, event("write", { path: ".ratchet/plan.md" }));
  assert.equal(artifact.allow, true);

  fs.mkdirSync(path.join(root, ".ratchet"), { recursive: true });
  fs.writeFileSync(path.join(root, ".ratchet", "plan.md"), "# Plan\n1. step\n");
  const allowed = decide(root, event("write", { path: "src/a.ts" }));
  assert.equal(allowed.allow, true);
});

test("decide: the gate artifact is writable before the gate opens", (t) => {
  const root = emptyRepo(t);
  const contract = createContract(root, {
    goal: "bend",
    role: "coder",
    scope: ["**/*.bend", "LAWS.bend", "PROOF.bend"],
    gates: [{ artifact: "LAWS.bend", before: ["**/*.bend"], message: "write the law first" }],
  });
  saveContract(root, contract);

  assert.equal(decide(root, event("write", { path: "LAWS.bend" })).allow, true);
  assert.equal(decide(root, event("write", { path: "PROOF.bend" })).allow, false);
  assert.equal(decide(root, event("write", { path: "code.bend" })).allow, false);

  fs.writeFileSync(path.join(root, "LAWS.bend"), "law x\n");
  assert.equal(decide(root, event("write", { path: "code.bend" })).allow, true);
});

test("decide: file budget blocks a new path", (t) => {
  const { root, contract } = repo(t, { maxFiles: 1 });
  record(root, event("write", { path: "src/a.ts" }), {
    allow: true,
    op: "write",
    paths: ["src/a.ts"],
    runId: contract.id,
  });
  const decision = decide(root, event("write", { path: "src/b.ts" }));
  assert.equal(decision.allow, false);
  assert.match(decision.reason, /budget/i);
});

test("decide: write budget blocks a repeat write", (t) => {
  const { root, contract } = repo(t, { maxFiles: 10, maxWrites: 1 });
  record(root, event("write", { path: "src/a.ts" }), {
    allow: true,
    op: "write",
    paths: ["src/a.ts"],
    runId: contract.id,
  });
  const decision = decide(root, event("write", { path: "src/a.ts" }));
  assert.equal(decision.allow, false);
  assert.match(decision.reason, /budget/i);
});

test("decide: only a top-level scratch directory is throwaway", () => {
  assert.equal(isScratchPath("scratch/a.md"), true);
  assert.equal(isScratchPath("tmp/a.md"), true);
  assert.equal(isScratchPath(".t3/scratch/a.md"), false);
  assert.equal(isScratchPath("src/tmp/a.md"), false);
});

test("decide: a denial opens with the refused path and names rule, trigger, owner", (t) => {
  const { root } = repo(t);
  const decision = decide(root, event("write", { path: "lib/a.ts" }));
  assert.equal(decision.allow, false);
  assert.equal(decision.reason.split("\n")[0], "lib/a.ts: denied");
  assert.match(decision.reason, /rule:    scope/);
  assert.match(decision.reason, /trigger: path "lib\/a\.ts"/);
  assert.match(decision.reason, /caller:  owner of /);
  assert.equal(decision.rule, "scope");
  assert.equal(decision.trigger, "path");
  assert.equal(decision.caller, "owner");
});

test("decide: a no-contract denial still opens with the refused path", (t) => {
  const root = emptyRepo(t);
  const decision = decide(root, event("write", { path: "lib/a.ts" }));
  assert.equal(decision.allow, false);
  assert.equal(decision.reason.split("\n")[0], "lib/a.ts: denied");
  assert.match(decision.reason, /rule:    contract required/);
  assert.match(decision.reason, /trigger: path "lib\/a\.ts"/);
  assert.match(decision.reason, /caller:  bystander \(no contract\)/);
  assert.match(decision.reason, /No active task contract/);
});

test("decide: a guest and a bystander are named as such", (t) => {
  const { root, contract } = repo(t);
  contract.session_id = "lead";
  contract.aliases = ["worker"];
  saveContract(root, contract);

  const guest = decide(root, { harness: "test", session_id: "worker", tool: "write", input: { path: "lib/a.ts" } });
  assert.equal(guest.allow, false);
  assert.equal(guest.caller, "guest");
  assert.match(guest.reason, /caller:  guest of /);

  const owner = decide(root, { harness: "test", session_id: "lead", tool: "write", input: { path: "lib/a.ts" } });
  assert.equal(owner.caller, "owner");

  // A manual contract has no lead, so a harness session using it is a bystander.
  const manual = repo(t);
  const bystander = decide(manual.root, {
    harness: "test",
    session_id: "stranger",
    tool: "write",
    input: { path: "lib/a.ts" },
  });
  assert.equal(bystander.allow, false);
  assert.equal(bystander.caller, "bystander");
  assert.match(bystander.reason, /caller:  bystander of /);
});

test("decide: a compound bash denial names the failing segment", (t) => {
  const { root } = repo(t, { scope: ["src/**"] });
  const decision = decide(root, event("bash", { command: "printf 'x' > src/a.ts && printf 'y' > lib/b.ts" }));
  assert.equal(decision.allow, false);
  assert.equal(decision.reason.split("\n")[0], "lib/b.ts: denied");
  assert.match(decision.reason, /segment: 2 of 2: printf 'y' > lib\/b\.ts/);
});

test("decide: a compound hard-rule denial names the failing segment", (t) => {
  const { root } = repo(t);
  const decision = decide(root, event("bash", { command: "echo ok && git push --force origin main" }));
  assert.equal(decision.allow, false);
  assert.equal(decision.reason.split("\n")[0], "git push --force origin main: denied");
  assert.match(decision.reason, /rule:    hard rule: force push \(force-push\)/);
  assert.match(decision.reason, /segment: 2 of 2: git push --force origin main/);
});

test("decide: a compound denial blames the segment that wrote, not an earlier mention", (t) => {
  const { root } = repo(t, { scope: ["src/**"] });
  const readFirst = decide(root, event("bash", { command: "echo lib/a.ts && printf 'y' > lib/a.ts" }));
  assert.equal(readFirst.allow, false);
  assert.equal(readFirst.reason.split("\n")[0], "lib/a.ts: denied");
  assert.match(readFirst.reason, /segment: 2 of 2: printf 'y' > lib\/a\.ts/);

  const writeFirst = decide(root, event("bash", { command: "printf 'y' > lib/a.ts && echo lib/a.ts" }));
  assert.equal(writeFirst.allow, false);
  assert.match(writeFirst.reason, /segment: 1 of 2: printf 'y' > lib\/a\.ts/);
});

test("decide: an approved hard rule does not steal the segment hint from a denied write", (t) => {
  const { root, contract } = repo(t, { scope: ["src/**"] });
  contract.approvals = [{ rule: "hard-reset", reason: "reset scratch tree", at: new Date().toISOString() }];
  saveContract(root, contract);

  const decision = decide(root, event("bash", { command: "echo $(echo x > lib/a.ts); git reset --hard HEAD" }));
  assert.equal(decision.allow, false);
  assert.equal(decision.reason.split("\n")[0], "lib/a.ts: denied");
  assert.match(decision.reason, /segment: 1 of 2: echo \$\(echo x > lib\/a\.ts\)/);
});

test("decide: denials do not offer a route around the rule", (t) => {
  const { root } = repo(t, { scope: ["src/**"] });
  const scoped = decide(root, event("write", { path: "lib/a.ts" }));
  assert.doesNotMatch(scoped.reason, /run the command by hand/);
  assert.doesNotMatch(scoped.reason, /start a new contract/);
  assert.doesNotMatch(scoped.reason, /start a contract for a different path/);
  assert.match(scoped.reason, /ratchet task rescope --add "lib\/\*\*"/);

  const outsidePath = path.join(outsideDir(t, "decide-boundary-"), "leak.txt");
  const outside = decide(root, event("write", { path: outsidePath }));
  assert.equal(outside.allow, false);
  assert.equal(slashes(outside.reason.split("\n")[0]), `${slashes(outsidePath)}: denied`);
  assert.doesNotMatch(outside.reason, /run the command by hand/);
  assert.doesNotMatch(outside.reason, /start a contract in a repo/);
});

test("decide: idle and inline denials use repo-fit, language-neutral examples", (t) => {
  const root = emptyRepo(t);
  const idle = decide(root, event("write", { path: "lib/a.ts" }));
  assert.match(idle.reason, /--scope "lib\/\*\*"/);
  assert.match(idle.reason, /probe script under the temp folder/);
  assert.doesNotMatch(idle.reason, /probe\.py/);
  assert.doesNotMatch(idle.reason, /--scope "src\/\*\*"/);

  const { root: scoped } = repo(t);
  const inline = decide(scoped, event("bash", { command: "python3 - <<'EOF'\nprint(1)\nEOF" }));
  assert.equal(inline.allow, false);
  assert.match(inline.reason, /Inline interpreter code/);
  assert.match(inline.reason, /probe script under the temp folder/);
  assert.doesNotMatch(inline.reason, /probe\.py/);
});

test("decide: an idle inline payload points at the temp probe file", (t) => {
  const root = emptyRepo(t);
  const denied = decide(root, event("bash", { command: 'node -e "console.log(1)"' }));
  assert.equal(denied.allow, false);
  assert.match(fixLine(denied), /^write the code to .*ratchet-probe and run that file$/);
});

test("decide: a multi-line detail stays indented and a quoted command stays readable", (t) => {
  const root = emptyRepo(t);
  const idle = decide(root, event("write", { path: "lib/a.ts" }));
  const lines = idle.reason.split("\n");
  const firstDetail = lines.findIndex((line) => line.includes("No active task contract"));
  assert.ok(firstDetail > 0);
  for (const line of lines.slice(firstDetail)) {
    assert.ok(line.startsWith("  "), `detail line is not indented: ${line}`);
  }

  const { root: scoped } = repo(t);
  const inline = decide(scoped, event("bash", { command: 'node -e "console.log(1)"' }));
  assert.match(inline.reason, /trigger: command 'node -e "console\.log\(1\)"'/);
});

test("decide: idle denials name the exact start, bind or deploy command", (t) => {
  const root = emptyRepo(t);
  const idle = decide(root, event("write", { path: "lib/a.ts" }));
  assert.equal(
    fixLine(idle),
    'ratchet init && ratchet task start --attest --role coder --goal "unblock lib/a.ts" --scope "lib/**"',
  );

  const deploy = decide(root, event("bash", { command: "git push origin main" }));
  assert.equal(
    fixLine(deploy),
    'ratchet init && ratchet task start --role deploy --goal "ship the branch" --verify "gh run watch"',
  );

  const hard = decide(root, event("bash", { command: "git push --force origin main" }));
  assert.match(fixLine(hard), /^ratchet init && ratchet task start --attest .* --scope "\*\*"$/);

  // A session that was never bound joins the live lead instead of starting a
  // second writer contract the repo would refuse.
  const { root: bound } = repo(t);
  const contract = createContract(bound, { goal: "lead", role: "coder", scope: ["src/**"] });
  contract.session_id = "lead";
  saveContract(bound, contract);
  const unbound = decide(bound, {
    session_id: "worker",
    tool: "write",
    input: { path: "src/a.ts" },
  });
  assert.equal(fixLine(unbound), `ratchet task bind --session worker --run ${contract.id}`);
});

test("decide: the idle start fix runs and admits the refused write", (t) => {
  const root = emptyRepo(t);
  const idle = decide(root, event("write", { path: "lib/a.ts" }));
  const fix = fixLine(idle);
  assert.ok(fix.startsWith("ratchet init && "), fix);
  const command = fix.slice("ratchet init && ".length);
  const goal = /--goal "([^"]+)"/.exec(command)?.[1];
  const scopes = [...command.matchAll(/--scope "([^"]+)"/g)].map((match) => match[1]);
  assert.equal(goal, "unblock lib/a.ts");
  assert.deepEqual(scopes, ["lib/**"]);
  assert.ok(command.includes("--attest "), command);

  // Run both steps of the fix through the real CLI. This is the proof that
  // the line is usable, not a template that looks like a command.
  const init = spawnSync(process.execPath, [BIN, "init"], { cwd: root, encoding: "utf8" });
  assert.equal(init.status, 0, init.stderr);
  const args = [
    "task", "start", "--attest", "--role", "coder", "--goal", goal,
    ...scopes.flatMap((scope) => ["--scope", scope]),
  ];
  const started = spawnSync(process.execPath, [BIN, ...args], { cwd: root, encoding: "utf8" });
  assert.equal(started.status, 0, started.stderr);

  const retry = decide(root, event("write", { path: "lib/a.ts" }));
  assert.equal(retry.allow, true, retry.reason);
});

test("decide: scope, read-only and no-scope fixes name the real contract values", (t) => {
  const { root } = repo(t);
  const scope = decide(root, event("write", { path: "lib/a.ts" }));
  assert.equal(fixLine(scope), 'ratchet task rescope --add "lib/**" --reason "widen for lib/a.ts"');

  const { root: guestRoot, contract: guestContract } = repo(t);
  guestContract.session_id = "lead";
  guestContract.aliases = ["worker"];
  saveContract(guestRoot, guestContract);
  const guest = decide(guestRoot, {
    session_id: "worker",
    tool: "write",
    input: { path: "lib/a.ts" },
  });
  const guestFix = fixLine(guest);
  assert.match(guestFix, /^use a path under "src\/\*\*" instead of lib\/a\.ts/);
  assert.ok(guestFix.includes(guestContract.id), guestFix);

  const { root: readOnly } = repo(t, { readOnly: true });
  const denied = decide(readOnly, event("write", { path: "src/a.ts" }));
  assert.equal(
    fixLine(denied),
    'ratchet task start --force --attest --role coder --goal "unblock src/a.ts" --scope "src/**"',
  );

  const noScopeRoot = emptyRepo(t);
  const noScope = createContract(noScopeRoot, { goal: "no scope", role: "coder", scope: [] });
  saveContract(noScopeRoot, noScope);
  const noScopeDenied = decide(noScopeRoot, event("write", { path: "src/a.ts" }));
  assert.equal(noScopeDenied.rule, "no write scope");
  assert.equal(
    fixLine(noScopeDenied),
    'ratchet task rescope --add "src/**" --reason "scope for src/a.ts"',
  );
});

test("decide: state, deny and boundary fixes name the target or the human action", (t) => {
  const { root } = repo(t, { scope: ["src/**", ".ratchet/plan.md"] });
  const guard = decide(root, event("write", { path: ".ratchet/config.json" }));
  assert.equal(
    fixLine(guard),
    "none in this task; a human or the ratchet CLI must change .ratchet/config.json",
  );

  const { root: denyRoot, contract: denyContract } = repo(t, { deny: ["src/secret/**"] });
  const denied = decide(denyRoot, event("write", { path: "src/secret/a.ts" }));
  assert.equal(
    fixLine(denied),
    `choose a path the contract allows; "src/secret/**" stays denied by ${denyContract.id} and rescope cannot widen a deny`,
  );

  const { root: boundaryRoot } = repo(t);
  const leak = path.join(outsideDir(t, "decide-fix-boundary-"), "leak.txt");
  const boundary = decide(boundaryRoot, event("write", { path: leak }));
  assert.equal(
    slashes(fixLine(boundary)),
    `keep the write inside ${slashes(boundaryRoot)} or the temp folder; ${slashes(leak)} is outside both`,
  );

  const gateRoot = emptyRepo(t);
  const gate = createContract(gateRoot, {
    goal: "gate",
    role: "coder",
    scope: ["src/**", ".ratchet/plan.md"],
    gates: [{ artifact: ".ratchet/plan.md", before: ["src/**"], message: "write the plan first" }],
  });
  saveContract(gateRoot, gate);
  const gated = decide(gateRoot, event("write", { path: "src/a.ts" }));
  assert.equal(fixLine(gated), "write .ratchet/plan.md first; it opens the gate for src/a.ts");

  const { root: targetRoot } = repo(t);
  const unresolved = decide(targetRoot, event("write", { content: "x" }));
  assert.equal(
    fixLine(unresolved),
    "pass the path in the tool call: path, filePath, file_path, file, or target",
  );

  const inline = decide(targetRoot, event("bash", { command: "python3 - <<'EOF'\nprint(1)\nEOF" }));
  assert.match(fixLine(inline), /^write the inline code to .*ratchet-probe and run that file$/);
});

test("decide: budget fixes carry the exact next number and the refused path", (t) => {
  const { root, contract } = repo(t, { maxFiles: 1 });
  record(root, event("write", { path: "src/a.ts" }), {
    allow: true,
    op: "write",
    paths: ["src/a.ts"],
    runId: contract.id,
  });
  const files = decide(root, event("write", { path: "src/b.ts" }));
  assert.equal(
    fixLine(files),
    'ratchet task escalate --max-files 2 --reason "file budget for src/b.ts"',
  );

  const { root: writeRoot, contract: writeContract } = repo(t, { maxFiles: 10, maxWrites: 1 });
  record(writeRoot, event("write", { path: "src/a.ts" }), {
    allow: true,
    op: "write",
    paths: ["src/a.ts"],
    runId: writeContract.id,
  });
  const writes = decide(writeRoot, event("write", { path: "src/a.ts" }));
  assert.equal(
    fixLine(writes),
    'ratchet task escalate --max-writes 2 --reason "write budget for src/a.ts"',
  );
});

test("decide: hard-rule, sandbox and deploy fixes are actionable", (t) => {
  const { root } = repo(t);
  const force = decide(root, event("bash", { command: "git push --force origin main" }));
  assert.equal(
    fixLine(force),
    'ratchet approve --rule force-push --reason "human approved force-push: git push --force origin main"',
  );

  const sudo = decide(root, event("bash", { command: "sudo rm -rf /tmp/x" }));
  assert.equal(
    fixLine(sudo),
    'none in this task; a human must change "sudo rm -rf /tmp/x" so it no longer triggers privilege escalation',
  );

  const { root: sandboxRoot } = repo(t);
  const config = defaultConfig(sandboxRoot);
  config.sandbox = { enabled: true, required: true };
  saveConfig(sandboxRoot, config);
  const sandbox = decide(
    sandboxRoot,
    event("bash", { command: "echo x > src/a.ts" }),
    { sandboxDetect: () => ({ backend: null, reason: "bwrap not found" }) },
  );
  assert.match(
    fixLine(sandbox),
    /^install (bwrap(?: in WSL2)?|sandbox-exec), or set sandbox\.required false in \.ratchet\/config\.json$/,
  );

  const deployRoot = tempRepo(t);
  const deployContract = createContract(deployRoot, { goal: "ship", role: "coder", scope: ["**"] });
  saveContract(deployRoot, deployContract);
  const deploy = decide(deployRoot, event("bash", { command: "git push origin main" }));
  assert.equal(fixLine(deploy), "run ratchet check");
});

test("decide: a forced start names the bind command for a session caller", (t) => {
  const { root, contract } = repo(t);
  contract.session_id = "lead";
  saveContract(root, contract);
  const decision = decide(root, {
    session_id: "worker",
    tool: "bash",
    input: { command: "ratchet task start --force --goal x --scope src/**" },
  });
  assert.equal(decision.rule, "forced start ownership");
  assert.equal(fixLine(decision), `ratchet task bind --session worker --run ${contract.id}`);
});

test("decide: the fix is recorded with the denial", (t) => {
  const root = emptyRepo(t);
  const decision = decide(root, event("write", { path: "lib/a.ts" }));
  record(root, { ...event("write", { path: "lib/a.ts" }), harness: "test" }, decision);
  const rows = readJsonl(path.join(root, ".ratchet", "events.jsonl"));
  assert.equal(rows.length, 1);
  assert.equal(rows[0].fix, decision.fix);
  assert.equal(
    rows[0].fix,
    'ratchet init && ratchet task start --attest --role coder --goal "unblock lib/a.ts" --scope "lib/**"',
  );
});

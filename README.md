# Ratchet

<p align="center">
  <img src="./assets/readme/hero.svg" width="100%" alt="Ratchet: the agent does not decide when the work is done. A terminal shows an allowed write, a denied write and a passing check, with adapters for pi, Claude Code, OpenCode, T3 Code and Codex.">
</p>

[![ci](https://github.com/shivam2014/ratchet/actions/workflows/ci.yml/badge.svg)](https://github.com/shivam2014/ratchet/actions/workflows/ci.yml)
[![license: MIT](https://img.shields.io/badge/license-MIT-blue.svg)](LICENSE)
[![node 20+](https://img.shields.io/badge/node-20%2B-brightgreen.svg)](package.json)

Ratchet is a harness-neutral contract and verification gate for coding agents. It runs as a small Node CLI with no model, no API key, and no network call in the enforcement path. `ratchet ci` is the one on-demand exception: it reads an authenticated `gh` for one commit and caches the answer.

## See it work

```console
$ ratchet task start --role coder --goal "add hello file" --scope "src/**"
scope:   src/**
verify:  npm run test

$ echo '{"harness":"demo","tool":"write","input":{"path":"lib/leak.txt"}}' | ratchet guard
{"allow":false,"reason":"lib/leak.txt is outside scope [src/**]. ..."}
exit=2

$ ratchet check
PASS  verify-1  (0.2s)

$ ratchet done
DONE  <run-id>
checks: verify-1=pass
```

`npm run demo` reproduces that sequence end to end in a temporary repo, including the blocked write.

## Why

Agent instructions decay. A `SKILL.md` or `AGENTS.md` line is a suggestion the model may skip at turn 40. A type error, a failing lint rule, a test, a denied write, or a red CI check is not.

Ratchet puts the repeatable part of the workflow outside the model loop:

- **One contract per thread.** Goal, role, writable paths, budgets, verification commands. A contract is bound to a harness session, so two leads do not share scope.
- **Two enforcers.** An in-loop adapter for fast feedback; git and CI for the authority.
- **One rule table.** Every correction is paired with the mechanism that makes it impossible to repeat.

## The contract

The whole policy is a small JSON file, readable by any harness, script, or CI job:

| Field | What it means |
|---|---|
| `scope` | Writable globs. A path that does not match is denied. |
| `deny` | Always blocked, even inside scope. |
| `budgets` | Caps on distinct files and writes. Crossing a cap denies. Scratch files (`tmp-*`, `*.tmp`, `scratch/`) and paths inferred from bash do not count. |
| `verify` | Commands `ratchet check` runs. `ratchet done` refuses unless all exit 0. A non-read-only contract needs at least one that can fail, or `--attest` when no command can judge the work. |
| `requireBrief` / `requirementsHash` | The requirements brief is required for this run, plus the hash it was started with. `check` and `done` refuse if the file disappears or changes. |
| `role` | Capability profile: coder, reviewer, writer, deploy, or a repo-defined role. `deploy` may push from a clean tree and cannot write files. |
| `goal` | Audit label. |
| `session_id` / `aliases` | The lead harness session and any worker sessions bound with `ratchet task bind`. Empty means a manual contract. |

A missing, malformed, or stale contract fails closed: writes are denied until a valid contract exists.

## How it works

<p align="center">
  <img src="./assets/readme/flow.svg" width="100%" alt="How Ratchet runs: the contract feeds an in-loop guard that allows or denies tool calls, and an out-of-loop check that produces evidence for done and CI.">
</p>

Ratchet participates at three points only:

1. **Before the loop.** `ratchet prompt` renders a deterministic Markdown brief from `contract.json`. It is string formatting, not generation.
2. **During the loop.** The adapter sends one tool call as JSON to `ratchet guard`, which returns allow or deny from path, scope, and budget rules. With `sandbox.enabled`, a bash allow also carries a fenced command; an adapter that can rewrite tool input applies it.
3. **After the loop.** `ratchet check` runs the repo's own commands and records exit codes; `ratchet done` reads that evidence and refuses to close if any check failed.

The adapter is deliberately thin. It normalises one tool call to JSON, calls `ratchet guard`, and blocks on exit 2. All policy lives in the CLI, so every harness gets the same rules.

Hard rules are evaluated on the parsed command's argv, not on raw text. A heredoc body or a commit message that mentions `git push --force` is data; `g''it push --force` still resolves to a force push, and `sh -c` is parsed recursively. Command substitution is parsed as a nested command; an unbalanced substitution fails closed.

```json
{"harness":"opencode","tool":"write","input":{"path":"src/a.ts"},"cwd":"/repo"}
```

`ratchet guard` returns `{"allow":true|false,"reason":"...","paths":[...]}` and exits 0 or 2. `--format claude` emits the `PreToolUse` JSON shape.

### Every denial names the fix

A denial states the rule it broke and the one sanctioned action that resolves it. The fix sits directly under the caller and is filled with the values of that denial, so it can be pasted into a terminal or followed without a second question:

```text
lib/a.ts: denied
  rule:    scope
  trigger: path "lib/a.ts"
  caller:  owner of 20261129-180523-every-denial-names-its-fix (lead ses_abc)
  fix:     ratchet task rescope --add "lib/**" --reason "widen for lib/a.ts"
  lib/a.ts is outside scope [src/**].
  Widen this contract: ratchet task rescope --add "lib/**" --reason "widen for lib/a.ts"
  Or write inside the current scope: src/**.
```

The line uses the real path, scope glob, run id, rule id or budget number; it never contains a placeholder. A rule with no in-task route says so and names what a human must change, for example `none in this task; a human or the ratchet CLI must change .ratchet/config.json`. A rule with two real options names the primary in the fix and keeps the alternative in the detail. The same line travels in the decision as `fix` and in the event row, so a report after the fact still shows how the denial could have been resolved. The fix never widens a rule: a contract deny stays denied, and the fix says rescope cannot widen it.

## Install

```bash
git clone https://github.com/shivam2014/ratchet ~/ratchet
cd ~/ratchet
npm link
ratchet init
```

`npm link` puts the `ratchet` binary on your PATH. If you would rather not use it:

```bash
ln -s "$PWD/bin/ratchet.mjs" ~/.local/bin/ratchet
```

`ratchet init` detects `package.json` scripts (`check`, `lint`, `typecheck`, `test`, `build`) and writes `.ratchet/config.json`.

## Platforms

The CLI runs on macOS, Linux, and Windows with Node >= 20. `npm link` puts `ratchet` on PATH on every platform; without it, run `node bin/ratchet.mjs` directly, or add a wrapper for your shell.

| Platform | Shell runner | Kernel write fence |
|---|---|---|
| macOS | `/bin/sh -c` | Seatbelt (`sandbox-exec`) |
| Linux | `/bin/sh -c` | bubblewrap (`bwrap`) when installed |
| Windows | `cmd.exe /d /s /c` | WSL2 + `bwrap`; no native fence, so `sandbox.required` fails closed |

- **Sandbox**: Seatbelt on macOS, `bwrap` on Linux. On Windows, `detectSandbox` looks for `wsl.exe` and `bwrap` inside the default WSL2 distro; when both exist the command runs through `wsl.exe --exec bwrap`, with the payload base64-wrapped so `cmd.exe` and Git Bash cannot mangle it. Native Windows without WSL has no kernel fence: `sandbox.required` refuses instead of running unfenced. `ratchet doctor` reports the backend.
- **Git hooks**: the pre-commit hook is `ratchet hook pre-commit`; when `RATCHET_SESSION` is set it passes that thread as `--session`. Git for Windows ships `sh`, so the hook runs there as it does on macOS and Linux.
- **Shells**: the guard parses bash/POSIX command lines and, on Windows, `cmd.exe` and PowerShell write verbs (`del`, `copy`, `move`, `rmdir`, `Remove-Item`, `Set-Content`, `Out-File`, `cmd /c`, `powershell -Command`). This is a lexical classifier, not a PowerShell AST; an opaque payload is denied and an unresolved command is marked unchecked, so the git audit remains the backstop.
- **Paths**: scope globs are repo-relative and written with `/` on every platform; absolute paths in tool events may be native (`C:\...` or `/...`) and are resolved before scope checks. Scope and deny matching are case-insensitive on Windows, so `SRC` and `src` name the same tree and `.ENV` cannot slip past `.env` on NTFS.

CI runs the suite, the CLI stress matrix, the rule audit, and the diagram check on `ubuntu-latest`, `macos-latest`, and `windows-latest` with Node 22. That matrix is the cross-platform proof. Cases that need a primitive the host does not have are skipped with a reason, not weakened.

### User-level installs

A repo contract cannot write `~/bin` or `~/.agents`. For an explicit setup task, use a scoped user contract:

```bash
ratchet task start --user --role coder \
  --goal "install the atlas user commands" \
  --scope "~/bin/**" --scope "~/.agents/**" \
  --verify "node --version"
# ...install, then:
ratchet done
```

`--user` roots the contract at `$HOME`, creates `$HOME/.ratchet` on first use, and refuses `--scope "**"`; list the user paths instead. A nested repo's `.ratchet` still wins for paths inside that repo. This is the one sanctioned use of `$HOME` state: a narrow, explicit user contract, not a broad home contract.

A user root is shared, not a checkout. A contract scoped to `~/bin/**` does not deny `~/Documents/**`: paths outside its scope are allowed unbound, not charged to that contract. A session can start its own contract at `$HOME` while a manual contract is live; the manual stays the CLI fallback, and `status` shows each holder and its last write. Scope, gates and budget apply in scope; guard state and read-only still apply everywhere.

Editor `write`/`edit` calls inside a repo are guarded exactly like Bash. A write outside every ratchet repo is guarded when the session repo has a live contract, and left alone when it does not. Use `--user` when the task really is a user-level install; otherwise the refusal names the manual command.

### Research sessions

From `$HOME` with no live user contract, an idle `~/.ratchet` is inert: reads and `/tmp` probes run without a contract. If you want an audit trail, start a read-only researcher contract:

```bash
ratchet task start --role researcher --goal "read the current screen"
ratchet done          # checks: none (read-only)
```

`researcher` is read-only, needs no scope or verify, and `done` records a certificate with an empty check set. Inline interpreters (`python3 -c`, `node -e`, heredocs) are still denied because the guard cannot see their effects: write `/tmp/probe.py` and run it for a read-only probe, or put the code in a file inside the scope for task code. Compound shell lines are atomic; split `pkill ...; python3 ...` into separate calls if the second half is denied.

## Quick start

```bash
ratchet task start --role coder --goal "add retry to the uploader" --scope "src/upload/**"
# the agent works; writes outside scope are denied
ratchet check
ratchet done
```

`ratchet done` releases the contract. A new task starts with a new contract.

### Requirements intake

The eight intake questions live in `.ratchet/requirements.md`:

```bash
ratchet brief --init                    # write the empty template (refuses to overwrite without --force)
ratchet brief --check                   # list missing sections; exits 1 until every answer is real
ratchet brief --from answers.json       # or a Markdown file with "## <heading>" sections
```

The sections are outcome and success, what must never happen, out of scope, constraints, irreversible decisions, how it will be verified, existing patterns and rules, and unknowns and prototypes. Placeholders such as TBD and TODO do not count. With no flags and a terminal, `ratchet brief` prompts for the eight answers; otherwise it stays non-interactive so an agent can fill the file.

A contract can lock the brief by hash:

```bash
ratchet brief --check
ratchet task start --role coder --goal "..." --scope "src/**" --verify "npm test" --require-brief
```

`check` and `done` refuse if the file disappears or changes. Accept an intended edit on the record:

```bash
ratchet amend --brief --reason "clarified the rollback constraint"
```

### No verify, no contract

A non-read-only contract must resolve at least one verify command, from `--verify` or from the checks in `.ratchet/config.json`. `ratchet task start` and `ratchet run` refuse an empty list. They also refuse a command that cannot fail: `true`, `:`, `echo ...`, `printf ...`, `exit 0`, or whitespace. Read-only contracts (`--read-only`, or role `reviewer`/`scout`) are exempt because they do not claim to change the tree.

Some work has no command to fail: a document, a design review, a policy change. Declare that the check is an attestation instead:

```bash
ratchet task start --attest --role coder --goal "review the design" --scope "docs/**"
ratchet check --attest --by "Ada" --reason "read every section against the brief"
ratchet done
```

An attested contract runs no commands and does not adopt the checks in `.ratchet/config.json`. `--attest` and `--verify` cannot be combined, and a deploy contract cannot attest. An attestation records who reviewed the work, why, and the HEAD it covers in the run's `checks.json`. `done` accepts it only for a contract that declared it. The certificate prints `checks: none (attestation, not a command run)`, never `PASS`: an attestation is a recorded judgment, not a command result. A contract that carries any runnable command still has to run it; `ratchet check --attest` refuses that contract.

### Sessions and worker threads

A contract can be bound to one harness session, making "one contract per thread" real:

```bash
ratchet task start --session <lead-id> --role coder --goal "add retry" --scope "src/upload/**"
```

Without `--session` the contract stays manual and `.ratchet/current` is the fallback. With `--session`, the guard and the CLI resolve the contract by session. A repo root allows one writer contract at a time: a second writer is refused before any state changes, and the refusal names a sibling worktree. A read-only contract, or a deploy contract, may coexist with a writer because neither claims the staging area. A manual writer still blocks a session writer until it is finished or closed.

A worker session inherits the lead's boundary instead of starting a second contract:

```bash
ratchet task bind --session <child-id>                  # bind to the current contract
ratchet task bind --session <child-id> --run <lead-run> # or name the lead's run
ratchet task bind --session <child-id> --lead <lead-session-id>
```

The alias is stored in the contract (`aliases`). `ratchet check`, `ratchet done`, `ratchet task status`, `ratchet status`, and `ratchet digest --thread` accept `--session`. A worker can check the lead's contract, but only the lead session can close or amend it. A write from an unbound session in the same checkout is denied with the exact `task bind` command, and concurrent binds are serialized so five delegates cannot erase each other's alias.

**A repo root has one writer.** The first writer owns the git index and the working tree. A second writer is refused before its contract is written, and the refusal includes a `git worktree add` command for a concrete sibling path. `ratchet status` lists every live contract by id and says whether the root is a checkout or a user root. A user root keeps the shared model: a manual contract and session contracts may be live together, each fenced by its own scope.

A worktree inherits its main checkout's policy (checks, gates) with `ratchet init`, but owns its contract state:

```bash
git worktree add ../repo-feature -b feature
cd ../repo-feature && ratchet init
ratchet task start --role coder --goal "..." --scope "web/**" --verify "npm test"
```

The guard resolves the root from the write target and stops at the repository boundary, so a `$HOME` contract cannot deny a write in another checkout, worktree or not. `ratchet task start --user` refuses to run inside a repo for the same reason.

When the estimate was low, raise the live contract's budget instead of abandoning it:

```bash
ratchet task escalate --max-writes 200 --reason "two more test files than planned"
```

The contract records the old value, the new value, and the reason; `done` reports it. `escalate` only raises, and only the lead session can call it. A worker that needs more budget asks its lead.

When the task genuinely needs one more directory, widen the live contract instead of starting a parallel run:

```bash
ratchet task rescope --add "adapters/**" --reason "commit the adapter change"
```

The run, base, event log, and certificate stay the same, so observed paths keep their attribution. `done` reports `rescoped: ...` and `result.json` records the scope before and after. Scope is add-only; a role or base change still needs a new contract.

Tests written inside a task change the check surface, so `check` and `done` refuse until you accept the change on the record:

```bash
ratchet amend --reason "added assertions for the retry path"
ratchet amend --brief --reason "clarified the rollback constraint"
```

The amendment stores the old hash, the new hash, the changed files, and the reason in the contract. A requirements brief locked with `--require-brief` uses the same rule through `--brief`. The refusal still happens by default: an agent cannot weaken a check silently. If the task is wrong, close it without claiming success with `ratchet abandon --reason "..."`. `ratchet task start --force` replaces a live contract the caller owns (a manual contract, or the caller's own `--session`) and records the old one as abandoned. It never abandons another session's contract: the denial names the contract, its root, its owner, and the exact `abandon` command, and a session also gets the `bind` command.

A hard rule blocked a legitimate operation? A human can approve one for the live contract, on the record:

```bash
ratchet approve --rule force-push --reason "fresh public history"
ratchet approve --rule guard-install --reason "ship the adapter fix"
```

Approvable rules are `force-push`, `hard-reset`, `git-clean`, and `guard-install`. A forced push includes `--force-with-lease`, `--force-if-includes`, and a `+refspec`: they rewrite history the same way. The approval is stored in `contract.json`, reported by `done`, and written to `result.json`. Privilege escalation, `--no-verify`, disabling or uninstalling the guard, and scope denials are not approvable.

`--scope` takes one glob per flag; repeat it or use a comma-separated list (`--scope "src/**,tests/**"`). The default write budget is 120; pass `--max-writes` for a larger task. A top-level `tmp/` or `scratch/` is a probe; a task directory with that name deeper in the tree (`.t3/scratch/...`) counts as task files.

The global view is two commands: `ratchet evidence` for one run (contract, checks, changed paths, exceptions) and `ratchet digest` for the last 30 (done/open, checks, guard wiring, scope, rules). `digest --thread <session-or-alias>` narrows the whole report to one thread's contracts. Digest v2 separates the worker-fix queue (`attention`) from `decisions` — amendments, approvals, out-of-scope runs, failing checks, and CI failures — and `exceptions`, the same items with run ids and a short reason. Every decision names the next command. `digest --root <path>` is repeatable and prints one rollup per project, even when that project has no runs yet; there is no global registry. `digest` exits 1 when a worker fix or a human decision is outstanding. Blind runs that started before the adapter was first wired are reported as history, not as a current failure.

CI is evidence on demand, not a background ingest. `ratchet ci [--run <id>]` asks an authenticated `gh` for the run's commit (or `HEAD`) and prints `pass`, `fail`, `running`, or `unknown`. `evidence --ci` attaches that status to one certificate, and `digest --ci` asks for the current or latest run only, never every row. The answer is cached per commit in `.ratchet/ci-cache.json` for two minutes, so repeated reports do not hammer the API. A missing `gh`, a signed-out account, or a network failure is `unknown` with a reason; it never turns a run red or fails the command.

### Architecture boundaries

An optional config block declares import edges the repo does not want:

```json
{
  "architecture": {
    "forbidden": [{ "from": "src/ui/**", "to": "src/core/**", "reason": "ui imports core internals" }],
    "cycles": true
  }
}
```

`ratchet arch` scans `.js`, `.mjs`, `.cjs`, `.ts`, and `.tsx` import/require/export-from specifiers, resolves relative imports, and reports an edge when the importer matches `from` and the resolved target matches `to`. `cycles: true` reports import cycles among those files. When `architecture` exists, `ratchet check` runs this after the verify commands and a violation fails the check. This is a boundary check, not a design judge: it sees only edges the config names and cycles, not layering quality, naming, or intent.

`ratchet done` also audits the working tree with git. A changed path outside `scope` refuses the close, even when the write came from a shell command the classifier never saw. Temp paths (`/tmp`, `$TMPDIR`, `/var/folders`) are allowed; symlinks are resolved first. Interpreter payloads are not. Comma-separated scopes are accepted: `--scope "src/**,tests/**"`. `ratchet abandon --run <id>` closes a stranded run that no longer owns `current`; `ratchet abandon --session <id>` closes one session's contract.

The git pre-commit hook runs `ratchet hook pre-commit`. It reads the staged paths, refuses any path outside the live contract's scope or any runtime state (`.ratchet/current`, `.ratchet/runs/**`, `install.json`, `last-check.json`, `events.jsonl`), and only then runs the contract's verify commands. When `RATCHET_SESSION` is set, the hook passes it through as `--session`; with no live contract it falls back to the config's checks and warns that scope was not checked.

For a deploy-style contract, start with `--require-clean`; then `check` and `done` refuse while tracked files are modified, so the certificate covers a commit rather than a dirty working tree. Build the artifact from a clean checkout (`git archive HEAD` or a dedicated worktree), never from the live build directory.

## Write fence (optional)

A hook is policy. For a kernel boundary around bash writes, add this to `.ratchet/config.json`:

```json
{ "sandbox": { "enabled": true, "required": false } }
```

Under a live contract, a bash call then gets a profile that allows reads everywhere and writes only under the static roots of the contract's `scope`, the repo's git directory, temp directories, and common caches. A read-only contract keeps its scope closed, and guard state under `.ratchet` (active pointer, config, kill switch, run contracts and evidence) stays denied even when `scope` is `**`. A write anywhere else fails with `EPERM` inside the kernel, even when the shell classifier missed it. `required: true` refuses bash when the fence cannot be applied.

The backend is `sandbox-exec` (seatbelt) on macOS and `bubblewrap` when `bwrap` is installed on Linux. Native Windows has no kernel fence, so detection reports no backend and `required: true` fails closed; use WSL2 or the git audit there. `ratchet doctor` reports the backend. `ratchet status` reports what the run's recorded decisions prove: `on` names the backend that fenced at least one bash call, `off` says the fence did not act (disabled, advisory, or no fenced decision), and `unproven` says no bash call was recorded under this contract. A backend on `PATH` is not evidence that it acted. Run one command under the live profile by hand:

```bash
ratchet sandbox -- npm test
```

The OpenCode adapters apply the rewrite in `execute.before`; they are the only adapters that can, because their runtime executes the tool with the input the hook returns. Other harnesses receive the profile as metadata, not enforcement, and `required: true` denies there instead of pretending.

What the fence does not cover: write and edit tool calls (those are path-checked, not sandboxed), reads, network, and MCP calls or harnesses that do not route a delegate through the hook. It reopens the whole static root of each scope glob, not each matching file, and keeps `.git`, temp, and caches writable. A bare control command (`ratchet check`, `done`, `amend`, `abandon`, `sandbox`, or one `cd <dir> && ratchet ...`) runs outside the fence so it can write its own evidence; a compound command that includes it is fenced.

## Harnesses

```bash
ratchet install --harness pi,claude,opencode,t3,codex --project --yes
ratchet install --harness dsh --user --yes
ratchet status
```

| Harness | What `install` writes | In-loop strength |
|---|---|---|
| pi | `.pi/extensions/ratchet.ts`, `.pi/skills/ratchet-mode` | strong: `before_agent_start`, `tool_call`, `tool_result`, `agent_end` hooks |
| Claude Code | `.claude/settings.json` PreToolUse hook, `.claude/skills/ratchet-mode` | strong: `PreToolUse` |
| OpenCode | `.opencode/plugins/ratchet.js` (v2 API; v1 fallback), `.agents/skills/ratchet-mode` | partial: built-in tools and delegate briefs; MCP may bypass. Its hook can rewrite a bash command, so the optional write fence is real there |
| T3 Code (OpenCode provider) | OpenCode provider plugin: tool guard, delegate briefs, and post-write checks; git/CI stop | partial: no T3-native prompt/stop yet; the plugin resolves the repo from each call because T3 roots one OpenCode instance at the app workspace. The OpenCode rewrite applies |
| DeepSeek Harness (T3 Code) | `~/.dsh/plugins/ratchet.mjs`, one row in `~/.dsh/cordis.patch.yml`, `.agents/skills/ratchet-mode` | strong: prompt brief, pre-tool guard for every tool including MCP tools, delegate briefs and peer-brief checks, post-check context, and stop gate via steering. The sandbox fence is advisory because DSH cannot rewrite tool arguments; `sandbox.required` denies |
| Codex | `.codex/hooks.json` PreToolUse hook, `.agents/skills/ratchet-mode` | strong for `Bash`, `apply_patch`, and MCP; hosted tools are not covered; requires hook trust |
| Cursor | not auto-installed yet; same `PreToolUse` shape as Claude | strong, verify current hook config |

Global paths are `~/.pi/agent/extensions`, `~/.claude/settings.json`, `~/.config/opencode/plugins`, `~/.codex/hooks.json`, `~/.dsh/plugins` with `~/.dsh/cordis.patch.yml`, and `~/.agents/skills`. `ratchet status` reports adapters found on disk even when this repo has no install manifest, and labels them `(detected)`. It hashes each OpenCode, pi, and DSH adapter copy against the bundled file and prints `STALE <path>: run ratchet install --harness <name> --<scope>`; `ratchet doctor` reports the same check.

For Bash calls the adapter resolves the repo from the command's `cd` target first, then the tool's `workdir`, then absolute paths. A `cd ~/repo && git commit` is guarded by `~/repo` even when the tool's workdir is `$HOME`; setting the workdir to the repo is still the clearer habit. A write resolves the repo from its target and stops at that repo's boundary, so one checkout's contract never governs another's files.

T3 Code subagents share the plugin and their thread directory. The subagent call itself is checked as `delegate.before`, so the brief must carry goal, walls, verify, and open questions before the child starts. After that, a delegate works under the lead's contract only after `ratchet task bind --session <child-id>`; until then the denial names the lead and the exact bind command. Five concurrent binds are serialized by a state lock. The DeepSeek harness adapter covers T3 Code threads on the `deepseek_harness` provider and also sees MCP-backed T3 tools such as `delegate_task`.

In a repo with `.ratchet/config.json`, a write with no live contract is denied, not waved through; read-only commands (`git status`, `grep`) and `ratchet task start` remain allowed so the gate can be armed. Interpreter payloads — `python3 - <<EOF`, `node <<EOF`, `bun -e`, `sh -s`, `node -e`, `perl -e` — are denied even when the body names an in-scope path, because the guard cannot see the rest of it; write a probe script under the temp folder for a read-only probe, or put the code in a file inside the scope for task code.

`ratchet done` certifies only what it can audit. In a git root it diffs the tree against the contract's base and refuses changed paths outside scope. It also compares each changed path with a write the guard named or an amendment: one observed file does not cover a second, unobserved one. A bash command that names its files — `perl -pi`, `sed -i`, `rm`, a redirect — counts as observed from those paths. A script (`node fixture.mjs`, `npm run build`) is not: `done` names the scripts that ran and still requires `ratchet done --allow-unobserved "why"`; the exception records the paths and the commands in `result.json`. In a non-git root it refuses when the guard observed no writes, because observation is the only evidence there. A contract started after the edits cannot certify them silently. Attribution is not prevention: a script can still overwrite a file mid-run, so enable the sandbox fence (`sandbox.enabled`, optionally `required`) when that matters.

`git push` is a deploy, not a file write. A deploy contract pushes from a clean tree and cannot edit files:

```bash
ratchet task start --role deploy --goal "ship main" --verify "gh run watch"
```

A code contract may also push once `ratchet check` passed and every changed path is in scope; the deny reason names whichever of the two is missing.

Pin the deploy run in the verify command. A bare `gh run watch` attaches to the most recent run on the branch and can watch an unrelated workflow (a docs build); use `gh run watch <run-id> --exit-status` or a workflow-specific check.

`ratchet install` with no scope flag updates every location that already carries that harness's ratchet files: a user copy and a project copy converge in one command. `--user` and `--project` remain narrow filters; a user-only install warns when an older project copy still exists. OpenCode loads both copies, so a half-updated pair leaves the old root resolution shadowing the new one. `--dry-run` prints the plan without writing. Omit `--harness` in a terminal and Ratchet prompts with the harnesses it detected. `ratchet uninstall --harness ...` reverses only what the manifest says it installed.

## Commands

| Command | Does |
|---|---|
| `ratchet init` | Detect checks, write `.ratchet/config.json` and `rules.tsv` |
| `ratchet brief` | Requirements intake: `--init` writes the template, `--check` validates it, `--from <file>` renders JSON or Markdown answers; no flags prompts only on a terminal |
| `ratchet install` | Install adapters and skills for one or more harnesses |
| `ratchet uninstall` | Remove only the files Ratchet recorded |
| `ratchet update` | Bring every stale installed adapter copy up to the bundled file; acts by default like install, `--dry-run` prints the plan, `--force` replaces a foreign copy, restart the harness afterwards. Example: `ratchet update --dry-run` |
| `ratchet status` | Show the contract (optionally `--session`), its age, every live contract in the checkout, stranded runs, installed harnesses, enabled/disabled state, and whether the write fence acted (`on`, `off`, or `unproven`) |
| `ratchet disable` / `enable` | Kill switch for the guard, with a recorded reason |
| `ratchet task start` | Write a contract and make it current; `--session <id>` binds it to a thread; `--user` roots a narrow setup contract at `$HOME`; `--attest` declares an attested check instead of a command; `--role deploy` allows `git push` from a clean tree with no write scope; `--require-brief` locks a valid `.ratchet/requirements.md`; `--pstack` gates source behind the plan and sketch artifacts; `--bend` gates Bend code behind `LAWS.bend`; `--force` replaces a live contract the caller owns and marks it abandoned |
| `ratchet task status` | Show scope, budgets, check state, sandbox evidence, and session (`--session <id>` resolves the thread's contract) |
| `ratchet task bind` | Attach a worker `--session` to the lead's contract (`--run <id>` or `--lead <session-id>`); the worker inherits the boundary |
| `ratchet task escalate` | Raise a live contract's `--max-files`/`--max-writes` on the record (`--reason` required); lead session only, upward only |
| `ratchet task rescope` | Add write scope to a live contract on the record (`--add`, `--reason`); lead-only, keeps the same run, base, and observed paths |
| `ratchet prompt` | Render the contract brief to inject into a system prompt (`--session <id>`) |
| `ratchet guard` | Enforce one normalised tool event from stdin |
| `ratchet check` | Run the contract's verification commands, then the configured architecture boundary, and save evidence; `--attest --by <who> --reason "..."` records an attestation for a contract started with `--attest` (`--session <id>`) |
| `ratchet done` | Close the contract after a passing check or a recorded attestation; refuses changed paths that were neither observed nor amended; `--allow-unobserved "why"` accepts them as a recorded exception |
| `ratchet hook pre-commit` | Refuse staged paths outside scope or runtime state, then run the contract's verify commands |
| `ratchet report` | Show the allow/deny trail for a run; `--session <id>`; `--json` for machine output |
| `ratchet evidence` | Per-run certificate: checks, changed paths, out-of-scope changes, amendments, approvals, rules; `--run <id>`, `--session <id>`, `--ci`, `--json` |
| `ratchet digest` | Global view across recent runs: done/open, checks, guard wiring, scope, worker fixes, decisions, exceptions; `--thread <session-or-alias>` scopes it; `--root <path>` is repeatable; `--ci` adds the current run's cached CI status; exits 1 when a fix or decision is outstanding |
| `ratchet ci` | On-demand CI status for a run's commit (or `HEAD`) through an authenticated `gh`; cached per commit; `unknown` is not fatal |
| `ratchet arch` | Check declared import boundaries and cycles; not a design review |
| `ratchet merge` | Fast-forward the current branch from `--branch <name>` only when the tree is clean and every incoming path is in the live contract scope; `--review-by`/`--verdict`/`--note`/`--review-ref` attach an inline review; `--dry-run` prints the plan and leaves HEAD alone; writes `merge.json` beside the run. Example: `ratchet merge --branch feature --dry-run` |
| `ratchet review` | Record an independent reviewer run's verdict (`--work`, `--reviewer`, `--verdict pass or fail`, `--reason`, optional `--approach-hash`); a fail is a valid record; `--overwrite` replaces an existing `review.json`. Example: `ratchet review --work <run> --reviewer <run> --verdict pass --reason "read the diff"` |
| `ratchet history` | Retention for `.ratchet/runs`: delete finished runs older than `--max-age-days`, compact old event logs under `--max-bytes`, keep the newest `--keep-done`; dry run by default, `--apply` acts and records in `.ratchet/history.json`. Example: `ratchet history --max-age-days 30 --apply` |
| `ratchet done` | Refuse without passing evidence; write `result.json`; `--session <id>` closes that thread's contract even when `current` names another |
| `ratchet amend` | Re-baseline the locked check surface (`--brief` for the requirements brief) for the lead's contract; `--session <id>`; `--reason` is required and recorded |
| `ratchet abandon` | Close the live contract, a session's contract (`--session <id>`), or a stranded one (`--run <id>`); `--reason` is required and recorded |
| `ratchet approve` | Allow one operational hard rule (`force-push`, `hard-reset`, `git-clean`) for the lead's contract; `--session <id>`; `--reason` is required and recorded |
| `ratchet audit` | Validate every rule has a machine enforcer and a proof |
| `ratchet doctor` | Check the install; `--harness codex,claude` verifies hooks, trust, and no-op behaviour |
| `ratchet sync` | Write the managed `AGENTS.md` block; `--install` adds the OpenCode and git hooks |

## Evidence

- **688 deterministic unit and CLI tests**, no network. On non-Windows hosts 687 pass and 1 Windows-only check is skipped; on Windows the same case runs. `npm test`
- **32 CLI stress cases**, each in its own process. `npm run test:stress`
- **Real sessions** in Codex 0.163, Claude Code 2.1.258, pi 1.3.0, OpenCode 2.0.32, and T3 Code Nightly. The per-harness scripts drive real model sessions and need network plus a provider key; the unit and CLI suite does not.
- **13 rules** in `rules.tsv`, each with a machine enforcer and a proof. `ratchet audit`
- **CI** runs the suite, the stress matrix, and the rule audit on every push. Make it a required check in branch protection; that is the layer the model cannot talk around.
- **Bugs the tests caught**, recorded in [`docs/test-matrix.md`](docs/test-matrix.md): a `git -C` path escape, an `rm -f` operand skip, a Codex patch heredoc misclassified as a read, and others.

## Design principles

- **No model backend.** The CLI does not generate replies and does not treat the model's prose as evidence.
- **Fail closed.** Missing or malformed contracts block writes, and contracts are resolved per session so a sibling delegation cannot inherit another's scope. A worker only joins a lead through an explicit `ratchet task bind`.
- **Scope is audited, not inferred.** The guard reads explicit write paths and shell hints; `done` compares the working tree with git. A write the classifier missed still refuses the close. This is what keeps the gate stable as shells, interpreters, and tools change.
- **Evidence over prose.** The model's "done" message is not proof. The exit code of the repo's own checks is.
- **CI is evidence on demand.** The CLI does not poll or ingest workflows. When asked, it reads one commit's status through `gh`, caches it briefly, and reports `unknown` rather than guessing.
- **Boundaries are declared, not inferred.** `architecture.forbidden` and `architecture.cycles` make a narrow, deterministic check. It catches the edges the repo names; it does not claim to judge design.
- **Policy is not a sandbox by default.** A hook can be bypassed by an unhooked tool, an MCP call, or `--no-verify`. The optional write fence (`sandbox.enabled`) makes bash a kernel boundary when the adapter can rewrite the command; it is off by default and does not cover write tools, reads, network, MCP, or a child agent's own calls. The authority is still git and CI: a pre-commit hook for local feedback, required checks and branch protection for the real boundary.
- **One rule table.** `ratchet audit` fails when a rule claims a machine layer but names no enforcer or no proof. A check that has never failed on a real past mistake is a guess.

## State

```text
.ratchet/
  config.json
  requirements.md            requirements intake; hash-locked by task start --require-brief
  rules.tsv                  rule -> layer -> enforcer -> proof
  install.json               adapters installed from this repo
  current                    last started run id; CLI fallback, not ownership
  events.jsonl               decisions made with no live contract
  ci-cache.json              on-demand gh status per commit, short TTL, gitignored
  runs/<id>/
    contract.json
    events.jsonl             every allow/deny, append-only
    checks.json
    result.json
```

Contracts and events are plain JSON so any harness, script, or CI job can read them. Nothing is stored in a model's context.

## Status

v0.2.0. Implemented: explicit contracts, session-bound contracts and worker aliases, requirements intake and brief locking, the no-verify/no-op refusal, attested checks for work no command can judge, sandbox evidence in `status`, `guard`, `check`, `done`, `audit`, `amend`, `abandon`, `approve`, the stop gate, delegate brief checks (`delegate.before`), opt-in prompt routing, installers for five harnesses, a git pre-commit hook, and CI. The default path is still an explicit `ratchet task start`.

Routing is opt-in: set `auto.enabled` in `.ratchet/config.json`, and `ratchet hook` creates a contract from the prompt at submit time. It reads the prompt locally, makes no model call, and stores a hash rather than the raw text by default. See [`docs/vision.md`](docs/vision.md).

## What this is not

- **Not a replacement for pstack.** pstack is a library of engineering playbooks. Ratchet is the enforcement kernel those playbooks can call.
- **Not a sandbox by default.** A hook is policy, not a boundary. The optional write fence (`sandbox.enabled` in `.ratchet/config.json`) is a real kernel boundary for bash when it is enabled and the harness can rewrite the command; it is off by default and does not cover write/edit tools, MCP calls, a child agent's own calls, reads, or the network. For the full boundary, run the agent in a container or a read-only checkout and let CI be the authority.
- **Not a planner.** The contract is small on purpose.

## Docs

- [`docs/vision.md`](docs/vision.md): prompt to route to contract to guard to stop gate to CI.
- [`docs/design.md`](docs/design.md): the enforcement ladder, the pi orchestrator analysis, and the harness matrix.
- [`docs/routing.md`](docs/routing.md): routing research, the cascade design, and the evaluation plan.
- [`docs/universal-integration.md`](docs/universal-integration.md): the normalised lifecycle protocol and the adapter ladder.
- [`docs/hooks.md`](docs/hooks.md): the adapter contract and its limits.
- [`docs/flow.html`](docs/flow.html): the full run, step by step, with the contract fields and the CI layer.
- [`docs/test-matrix.md`](docs/test-matrix.md): every feature, how it is tested, and the bugs the tests caught.
- [`docs/pi-test.md`](docs/pi-test.md), [`docs/claude-test.md`](docs/claude-test.md), [`docs/opencode-test.md`](docs/opencode-test.md), [`docs/codex-test.md`](docs/codex-test.md): per-harness records.
- [`docs/t3.md`](docs/t3.md): the T3 Code provider-level integration and its limits.
- [`docs/pstack.md`](docs/pstack.md), [`docs/bend.md`](docs/bend.md): optional gates for pstack skills and Bend proofs.

## License

MIT. See [`LICENSE`](LICENSE).

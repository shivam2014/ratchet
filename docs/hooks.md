# How Ratchet hooks a harness

Ratchet has one adapter contract: a harness calls `ratchet guard` before a tool runs, and blocks the tool when the CLI exits 2. `guard` is the untyped endpoint the OpenCode 1.x adapter uses; every other adapter calls `ratchet hook`, which parses the same event and also carries typed events such as `delegate.before`.

The hook is the delivery mechanism. The policy lives in the CLI and the contract on disk, so every harness gets the same rules.

## The seam

```
model
  ↓
harness tool dispatch
  ├── built-in write / edit / bash ──→ adapter hook ──→ ratchet guard ──→ allow / deny
  ├── subagent ─────────────────────→ adapter hook ──→ delegate.before ──→ brief gate
  └── MCP tool ─────────────────────→ harness-dependent ──→ may bypass
                                              │
                                     git pre-commit ──→ CI required check ──→ merge blocked
```

OpenCode 2.x, T3 Code, Claude Code `Task`, and DeepSeek Harness `subagent`,
`subagent_fork`, and `delegate_task` route the delegate call through the hook.
Other harnesses still let a subagent start without the guard seeing the brief.

## Normalized event

The adapter sends one JSON object on stdin:

```json
{
  "harness": "opencode",
  "session_id": "ses_...",
  "agent": "build",
  "tool": "write",
  "input": { "path": "src/a.ts", "content": "..." },
  "cwd": "/repo"
}
```

`tool` is one of `write`, `bash`, `read`, `other`. The adapter maps the harness's names:

| Harness tool | Normalized |
|---|---|
| `write`, `edit`, `patch`, `MultiEdit`, `apply_patch` | `write` |
| `bash`, `shell`, `Bash` | `bash` |
| `read`, `grep`, `glob`, `Read` | `read` |
| everything else | `other` |

A delegate call (`subagent`, `delegate_task`, `Task`) is not mapped to a kind. It
becomes the separate `delegate.before` event described below, which carries the
brief instead of a path or a command.

## Decision

`ratchet guard` prints:

```json
{ "allow": false, "reason": "lib/a.ts is outside scope [src/**]", "paths": ["lib/a.ts"] }
```

and exits 0 or 2. The adapter turns exit 2 into the harness's block primitive.

## Delegate briefs

A delegated task is handed to another agent as a prompt. The child session does
not exist yet when the hook runs, so the brief is the only thing to check, and
it is the thing that matters. A delegate given a patch list has no room to
investigate or push back.

A delegate call is not a tool kind: it is its own event. OpenCode 2.x sends it
for `subagent` and for an MCP `delegate_task`; Claude Code sends it for `Task`.
The event is `delegate.before`, and it carries the same `input` as the call.

The guard reads the brief from the field the tool declares: `prompt` for
OpenCode's `subagent` and Claude's `Task`, `task` for T3's `delegate_task`. The
other names are fallbacks. A call that carries two different briefs is refused,
because the harness could start the child from either one. Then the brief needs
one fenced block:

````markdown
```delegate
goal: <the outcome in one sentence>
walls: <what must not happen: paths, behaviours, regressions>
verify: <the command or evidence that proves it>
open: <what the delegate must investigate and may push back on, or "none: <why>">
```
````

The block may be indented with its fence, for example inside a list item, and
its fields align with the fence. A shorter fence inside the block is content, so
open the block with more backticks than any fence you quote inside `walls`.

`open: none: <why>` is allowed and recorded. It is the honest declaration for a
mechanical task, and the guard does not guess intent from prose. Only the
declaration is stored, as `open_none`; the text after `none:` is not, so the
trail keeps its hash-only rule for prompt text. A missing block, or a field that
is empty or only a placeholder (`TBD`, `TODO`, `?`, `-`), is a denial. The reason
shows the template, so recovery is one rewrite.

A follow-up to a running child carries the child's `sessionID`. That is a
message, not a handoff: the child already has its brief, so the call is allowed
and recorded as a resume with the child session id.

The decision is recorded like a tool decision, with `op: "delegate"` and a
`delegate` object in the row: target agent, description, brief hash and length,
per-field lengths, and `open_none`. The brief text never reaches the trail.
`ratchet report` prints the row next to tool rows, and `ratchet evidence` counts
it under `guard.delegates`. With no live contract the row lands in
`.ratchet/events.jsonl`, and `ratchet report` shows it under `unbound`, even
when the repo has no run yet.

A contract may waive the block once, on the record:

```bash
ratchet approve --rule delegate-brief --reason "external brief format"
```

The waiver is an approval on the contract, so it appears in `ratchet evidence`
under exceptions.

What this does not do: it does not inspect prose for the shape of a patch list,
and it cannot make the child capable. A lead that fills the four fields and
still prescribes every edit has satisfied the gate. The block makes the brief
legible and puts the missing walls on the record, which is the part a guard can
hold.

## Write fence

With `sandbox.enabled` in `.ratchet/config.json`, an allow decision for a bash call also carries:

```json
{ "sandbox": { "backend": "seatbelt", "profile": "(version 1) ...", "command": "...", "enforced": true } }
```

An adapter that can rewrite tool input replaces the command with `sandbox.command`. The OpenCode 2.x hook can: the runtime executes the tool with the input returned from `execute.before`, and the adapter assigns `event.input.command`. OpenCode 1.x mutates `output.args`. Every other adapter can only allow or deny, so `enforced` is false and the profile is metadata; `sandbox.required` turns that into a denial instead of a silent no-op.

The fence is built from the live contract. It allows reads everywhere, denies `file-write*`, and reopens the static roots of `scope`, the repo's git directory, temp directories, common caches, and `/dev/null`. A read-only contract keeps its scope closed, and guard state under `.ratchet` stays denied even under a `**` scope. A write anywhere else fails with `EPERM` inside the kernel. It does not cover write/edit tools, reads, network, or MCP and subagent calls that bypass the hook.

`ratchet sandbox -- <command...>` runs one command under the live profile without an adapter. `ratchet doctor` reports the backend and whether the installed OpenCode adapter has the rewrite.

## Post checks

`post` in `.ratchet/config.json` holds fast commands that run after a write or bash tool event:

```json
{
  "post": [{ "id": "lint", "cmd": "npx eslint {files}" }]
}
```

`{files}` expands to shell-quoted, repo-relative code files the event touched. A command without `{files}` runs once per event. Failures come back as `hookSpecificOutput.additionalContext` on `PostToolUse`, so the agent sees the error on its next turn. They never block the tool call or the turn. The full verify still runs at `Stop`.

## Per-harness wiring

### pi

The extension maps `before_agent_start`, `tool_call`, `tool_result`, and `agent_end` onto `ratchet hook`. Prompt events need `.ratchet/config.json`; the rest need an active `.ratchet/current`.

| pi event | `ratchet hook` type |
|---|---|
| `before_agent_start` | `prompt.submit` |
| `tool_call` | `tool.before` |
| `tool_result` | `tool.after` |
| `agent_end` | `turn.stop` |

`tool_call` returns `{ block: true, reason }` on deny. `tool_result` and `agent_end` failures reach the model through `pi.sendMessage` with `customType: "ratchet"` and `triggerTurn: true`.

If the pi orchestrator extension is loaded, do not add this as a second independent handler. Call the same `decide()` from inside the orchestrator's existing `tool_call` handler. Two guards with two contracts is how drift starts.

### OpenCode 1.x / T3 Code on 1.x

On OpenCode 1.x only, the plugin is a default-exported function returning named hooks. The installer writes this shape to `ratchet-v1.js` when the detected major version is below 2.

```js
export const RatchetV1 = async ({ directory }) => ({
  "tool.execute.before": async (input, output) => {
    const result = spawnSync("ratchet", ["guard"], {
      input: JSON.stringify({ harness: "opencode", tool: input.tool, input: output.args, cwd: directory }),
      encoding: "utf8",
    });
    if (result.status === 2) throw new Error(result.stderr.trim());
  },
});
```

OpenCode turns a thrown error into a failed tool call and shows the message to the model.

Install with `ratchet sync --install`, or `ratchet install --harness opencode --project --yes`, which writes `.opencode/plugins/ratchet.js` using the adapter for the detected major version.

### Claude Code

`.claude/settings.json`:

```json
{
  "hooks": {
    "PreToolUse": [
      {
        "matcher": "Write|Edit|MultiEdit|Bash|Task",
        "hooks": [
          { "type": "command", "command": "/path/to/node /path/to/ratchet/adapters/claude/hook.mjs" }
        ]
      }
    ]
  }
}
```

The adapter no-ops outside a repo with `.ratchet/current`, so a user-level install never touches unrelated projects. Inside a contract it sends a normalized event to `ratchet hook` and translates the decision back to Claude Code's deny shape. `Task` is mapped to `delegate.before`, so the brief is checked before the child agent starts.

### Cursor

Use the same `PreToolUse` shape as Claude Code, then verify the current Cursor hook config. Cursor also reads `.claude/agents` and `.codex/agents`, so the skill and the contract travel; the hook wiring is the part to check.

### OpenCode

OpenCode 2.x replaced the v1 hook object with a default definition and a `setup` function:

```js
export default {
  id: "ratchet",
  setup: async (ctx) => {
    await ctx.tool.hook("execute.before", (event) => {
      // event.tool, event.id, event.input
      if (blocked) throw new Error("reason");
    });
    return () => {};
  },
};
```

The installer detects the OpenCode major version and writes the v2 file (`ratchet.js`) or the v1 file (`ratchet-v1.js`). A v1 plugin on a v2 runtime is skipped with a warning and no error, so the harness looks normal while the policy is off. Check for the plugin in the server log after any OpenCode upgrade.

`ctx.directory` is undefined on 2.0. Use `ctx.location.directory`.

The same handler sees a subagent call before the child session exists. The tool
is `subagent`, `event.input.prompt` is the brief, and the adapter sends it as
`delegate.before`. An MCP `delegate_task` carries its brief in `task`. A missing
brief block is refused with the template, so the next call carries the walls.

The 2.x hook can also rewrite a bash command by assigning `event.input.command`, because the runtime executes the tool with the input returned from `execute.before`. Do this only when the decision carries `sandbox.enforced`, and reinstall the adapter after upgrading: a pre-sandbox copy ignores the rewrite and the policy silently becomes advisory.

### DeepSeek Harness (DSH)

DSH exposes native Cordis lifecycle events, so its adapter is a small plugin rather than a shell hook. Install it once at user scope:

```bash
ratchet install --harness dsh --user --yes
```

The installer copies `adapters/dsh/ratchet.mjs` to `~/.dsh/plugins/ratchet.mjs` and adds one managed row to `~/.dsh/cordis.patch.yml`. DSH applies that home patch to every profile, including the `acp` profile T3 Code uses for `deepseek_harness` threads, so one install covers every T3 harness that runs on DSH. Start a new DSH session or restart T3 Code to load it.

| DSH event | Ratchet event | Adapter behavior |
|---|---|---|
| `tools/pre-execute` | `tool.before` | Maps `write`/`edit` to `write` and `bash` to `bash`; returns a deny decision on refusal. Covers MCP tools too because every tool call uses this pipeline. |
| `tools/pre-execute` | `delegate.before` | Matches `subagent`, `subagent_fork`, and `delegate_task` (including MCP-prefixed names), runs the peer-brief guard, then sends the brief to Ratchet. |
| `tools/post-execute` | `tool.after` | Runs post checks and attaches `additionalContexts` for the next step. |
| `agent/pre-step` | `prompt.submit` | Injects the contract brief or routing hint on a real user prompt; skips subagents and duplicate prompts. |
| `agent/turn-stopping` | `turn.stop` | Runs the stop gate and steers the agent with the failure reason when checks fail. |

The adapter resolves the repo from each call's target, command, delegate `cwd`, or session working directory, just like the OpenCode adapter. It is a no-op outside a repo with `.ratchet/config.json`. DSH `tools/pre-execute` can only allow, deny, ask, or cancel, not rewrite arguments, so the optional bash write fence stays advisory here; `sandbox.required: true` turns that into a denial instead of a silent skip. `ratchet doctor --harness dsh` checks the plugin file, home patch row, adapter freshness, and module exports.

### Codex

Codex 0.163 supports lifecycle hooks for `UserPromptSubmit`, `PreToolUse`, `PostToolUse`, and `Stop`. `PreToolUse` covers `Bash`, `apply_patch`, MCP tools, and other local function tools. Hosted tools such as web search do not use the hook path. Hooks require a trust review, or `--dangerously-bypass-hook-trust` for automation.

`~/.codex/hooks.json` holds one Ratchet handler per event, each in its own group:

```json
{
  "hooks": {
    "UserPromptSubmit": [
      {
        "hooks": [
          {
            "type": "command",
            "command": "/path/to/node /path/to/ratchet/adapters/codex/hook.mjs",
            "timeout": 30,
            "statusMessage": "ratchet: injecting contract"
          }
        ]
      }
    ],
    "PreToolUse": [
      {
        "matcher": "Bash|apply_patch|Edit|Write",
        "hooks": [
          {
            "type": "command",
            "command": "/path/to/node /path/to/ratchet/adapters/codex/hook.mjs",
            "timeout": 30,
            "statusMessage": "ratchet: checking contract"
          }
        ]
      }
    ],
    "PostToolUse": [
      {
        "matcher": "Bash|apply_patch|Edit|Write",
        "hooks": [
          {
            "type": "command",
            "command": "/path/to/node /path/to/ratchet/adapters/codex/hook.mjs",
            "timeout": 30,
            "statusMessage": "ratchet: recording result"
          }
        ]
      }
    ],
    "Stop": [
      {
        "hooks": [
          {
            "type": "command",
            "command": "/path/to/node /path/to/ratchet/adapters/codex/hook.mjs",
            "timeout": 600,
            "statusMessage": "ratchet: verifying"
          }
        ]
      }
    ]
  }
}
```

`ratchet install --harness codex --user` writes all four groups and one trust entry per handler in `~/.codex/config.toml`, under `[hooks.state."<hooks.json>:<event_name>:<group>:<handler>"]`. Event names are `user_prompt_submit`, `pre_tool_use`, `post_tool_use`, and `stop`. The hash algorithm in `lib/codex-trust.mjs` is verified against Codex 0.163 for all four events. If a hash stops matching after an upgrade, the hook stays untrusted rather than silently allowing writes. Run `/hooks` in the TUI to trust it again, or `node adapters/codex/trust.mjs` to recompute.

`ratchet doctor --harness codex` checks that all four hooks are present, each command is exact, every trust hash matches, and the adapter no-ops outside a contract.

The adapter maps `Bash` to `bash` with `{command}`, `apply_patch` to `write` with `{patch}`, and `Edit`/`Write` to `write` with `{path}`. Prompt events need `.ratchet/config.json`; tool and stop events need `.ratchet/current`. Outside those, every event exits 0 with no output. The responses are `hookSpecificOutput.additionalContext` for prompts, the deny JSON below for `PreToolUse`, `hookSpecificOutput.additionalContext` for failing post checks, and `{"decision":"block","reason":...}` for `Stop`.

```json
{
  "hookSpecificOutput": {
    "hookEventName": "PreToolUse",
    "permissionDecision": "deny",
    "permissionDecisionReason": "[ratchet] outside.txt is outside scope [src/**]"
  }
}
```

### Git and CI

- `.git/hooks/pre-commit` runs `ratchet check`. Local feedback.
- CI runs `ratchet check` and is marked required in branch protection. Authoritative.

## What the hook can see

Sees:

- the tool name and arguments,
- the cwd and session id,
- the agent id when the harness provides one,
- a delegate brief, where the harness sends `delegate.before` (OpenCode 2.x, T3 Code, Claude Code `Task`, DeepSeek Harness `subagent`/`delegate_task`).

Does not see:

- the full system prompt,
- the model's prose,
- an MCP tool call the harness does not route through the hook,
- a subagent call the harness does not route through the hook,
- a child agent's own tool calls when that child bypasses the hook.

## What the hook cannot stop

A hook is policy, not a boundary, unless the optional bash fence is enabled. Even then the fence covers only commands the adapter rewrites. Without it, a harness can:

- disable or edit the plugin,
- call an MCP tool that writes,
- spawn a subagent whose calls bypass the hook ([opencode #5894](https://github.com/sst/opencode/issues/5894)); the brief gate covers the handoff, not the child's own calls,
- use `git commit --no-verify`,
- edit `.ratchet/contract.json` if it has write access.

That is why the authoritative layers are outside the harness:

| Layer | Stops |
|---|---|
| Optional bash fence (`sandbox.enabled`) | Writes outside the contract's static roots for a bash command the adapter rewrote |
| Sandbox / container | Writes outside the mounted paths |
| Read-only checkout | Any write for a read-only role |
| Separate OS user | Writes to another user's files |
| Server-side branch protection | Merging without the required check |
| CODEOWNERS | Self-merging sensitive paths |
| CI required check | Landing a change the check rejects |

Ratchet makes the cheap path correct. The environment makes the wrong path impossible.

## Test one adapter without a harness

```bash
printf '%s' '{"harness":"test","tool":"write","input":{"path":"lib/a.ts"},"cwd":"/repo"}' \
  | ratchet guard
echo "exit=$?"
```

A correct block prints the reason on stderr and exits 2. If it exits 0, the adapter is sending the wrong tool name or the contract scope is too wide.

## Health check

`ratchet doctor` reports whether the contract, checks, and OpenCode adapter exist, which write fence backend is available, and whether the installed adapter can apply a sandbox rewrite. Add one line per adapter you install.

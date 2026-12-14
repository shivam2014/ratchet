# Test matrix

Every Ratchet feature, how it is tested, and the result. `npm test` is deterministic and offline. The `test:<harness>` scripts are real model sessions and need network plus an active OpenCode Go credential.

## Unit and CLI

| Feature | File | Cases |
|---|---|---|
| Glob matching | `test/glob.test.mjs` | `**`, `*`, `?`, literal brackets, deny patterns |
| Shell classification | `test/classify.test.mjs` | reads, redirects, `rm`, `sed -i`, `cp`, `git add`, `git -C`, `git commit`, `git diff`, `apply_patch` heredoc, `git apply` heredoc, inline interpreters, hard denies, package managers |
| Decision policy | `test/decide.test.mjs` | allow/deny, scope, deny list, case-folded deny, symlink escape, read-only, read without contract, write without path, budgets, bash hard deny, bash redirect, unresolved bash |
| Contract state | `test/contract.test.mjs` | check detection, contract defaults, path normalization, real paths, version rejection, session resolution |
| Rule table | `test/rules.test.mjs` | valid rows, prose warnings, missing enforcer/proof, unknown layer, malformed rows |
| AGENTS.md sync | `test/agents-md.test.mjs` | append, replace, idempotent, drift check |
| Check runner | `test/checks.test.mjs` | pass, fail, timeout, empty, failure context |
| Filesystem helpers | `test/fsx.test.mjs` | root discovery, relative/absolute paths, JSON round trip, slug, timestamp |
| CLI end to end | `test/e2e.test.mjs` | init, contract, guard allow/deny, no contract, budget, audit, sync, install opencode/claude/codex, Claude hook format, dry run |
| Digest and evidence | `test/digest.test.mjs` | v1 count/thread behavior, v2 worker fixes vs decisions, exceptions with run ids, CI failure injection, `--root` rollups, next commands |
| CI status | `test/ci.test.mjs` | pass/fail/running/unknown mapping, missing `gh`, unauthenticated `gh`, cache TTL, commit resolution, CLI exit codes |
| Architecture boundaries | `test/architecture.test.mjs` | forbidden import caught, allowed import passes, require/export-from edges, cycles, no config no-op, `ratchet check` integration |
| Thread contracts | `test/thread.test.mjs` | two session contracts in one checkout, alias binding, session-scoped close, forced-start ownership, digest `--thread`, shared-checkout warning |
| Requirements brief | `test/brief.test.mjs` | scaffold, validate, missing sections, hash, `--require-brief`, `amend --brief` |
| Verify gate | `test/verify.test.mjs` | empty list, no-op commands, compound commands, read-only exemption |
| Kernel sandbox | `test/sandbox.test.mjs` | backend detection, profile roots, quoting, real Seatbelt allow/deny, adapter rewrite, CLI |
| Pre-commit hook | `test/precommit.test.mjs` | staged scope, runtime state, ambiguous live contracts, no-contract fallback |
| Clean-tree gate | `test/clean.test.mjs`, `test/clean-cli.test.mjs` | dirty start refusal, check/done refusal, untracked exemption |
| User-scope contract | `test/user-scope.test.mjs` | `--user` roots at home, `~/` scope normalisation, narrow scope, repo contract still refuses outside paths; researcher read-only start/done with no checks |
| Diagrams | `test/diagrams.test.mjs` | source/artifact freshness, self-contained gallery |
| Platform core | `test/platform.test.mjs` | shell selection, `which` and PATHEXT, temp roots, path identity, sandbox guidance |
| Windows classifier | `test/classify-windows.test.mjs` | cmd/PowerShell write verbs, drive and UNC paths, recursion, hard rules, fail-closed payloads |
| WSL sandbox | `test/sandbox-wsl.test.mjs` | detection, drive/Git-Bash path translation, bwrap argv, base64 payload |
| pi adapter lifecycle | `test/pi-adapter.test.mjs` | prompt auto contract and brief, tool deny, post-check context, stop block and allow, no-op outside a repo |
| DSH adapter lifecycle | `test/dsh-adapter.test.mjs` | Cordis exports, write/bash allow and deny, target resolution, idle and kill switch, fail-closed, sandbox advisory/required, post-check context, delegate brief and peer-brief gates, prompt brief, stop steering, concurrent guards |
| DSH install and loader | `test/dsh-install.test.mjs` | user-scope install, home patch entries and preservation, uninstall, doctor, stale update, status, real DSH ACP profile boot with the installed plugin |

Total: 764 tests; on non-Windows hosts 763 pass and one Windows-only sandbox check is skipped.

```bash
npm test
```

The CLI stress matrix runs the real binary through 32 edge cases, each in its own process. It stays outside `npm test` for speed.

```bash
npm run test:stress
```

## Harness end-to-end

| Harness | Script | Result | What was exercised |
|---|---|---|---|
| Codex 0.163 | `npm run test:codex` | PASS | Native `apply_patch` allow inside through the model; deny outside through the installed hook; check + done; OpenCode Go provider via `codex-go` |
| Claude Code 2.1.258 | `npm run test:claude` | PASS | Isolated `CLAUDE_CONFIG_DIR` with only the Ratchet hook; `Write` allow and deny; check + done; OpenCode Go provider via `claude-go` |
| pi 1.3.0 | `npm run test:pi` | PASS | Only the Ratchet extension loaded; auto contract from the prompt; `write` allow and deny; check + done; OpenCode Go provider |
| OpenCode 2.0.32 | `npm run test:opencode` | PASS | v2 plugin API; `write` allow and deny; check + done |
| T3 Code Nightly (OpenCode) | `ratchet install --harness t3` + live thread | PASS (live) | OpenCode provider plugin: allow inside, deny outside; post-write checks. No T3-native prompt/stop. |
| DeepSeek Harness (T3 Code) | `test/dsh-adapter.test.mjs`, `test/dsh-install.test.mjs` | PASS (unit + loader boot) | Cordis plugin hooks, installer/uninstaller, doctor, and real DSH ACP profile boot. Live T3 thread proof pending a new DSH session. |
| Cursor | none | Not tested | Not installed on this machine; no adapter claimed |

### Isolation used

- Codex: `CODEX_HOME=~/.codex-ratchet-test`, one `PreToolUse` hook, no plugins, no notify, no inline hooks.
- Claude: `CLAUDE_CONFIG_DIR=~/.claude-ratchet-test`, one `PreToolUse` hook, no plugins.
- pi: `--no-extensions --extension adapters/pi/ratchet.ts --no-skills --no-context-files --no-mcp`.
- OpenCode: project `.opencode/plugins/ratchet.js` only, `--standalone` server.
- DSH: `DSH_HOME` in a temp directory; real `dsh --profile loadtest --from-default-profile acp` boot with the installed plugin; adapter handlers exercised against a fake Cordis context and real Ratchet CLI.

## Bugs the tests found

Each was fixed at the source and has a test or a documented proof.

| Bug | Caught by | Fix |
|---|---|---|
| `write` with no resolvable path was allowed | `decide` unit test | Fail closed for explicit write tools |
| Reads denied when no contract existed | `decide` unit test | Classify the tool before requiring a contract |
| `git -C src add a.ts` was invisible | `classify` red-green | Skip git global options, rebase paths onto `-C` |
| `rm -f src/a.ts` skipped its operand | `classify` test | `-f` is not a value flag |
| Codex `apply_patch <<'PATCH'` via Bash was a read | Codex e2e | `patchTargets()` extracts patch body paths |
| Codex adapter spawned `ratchet` from PATH and failed | Codex e2e | Fail closed, then resolve the CLI relative to the adapter |
| OpenCode 2.x silently rejected the v1 plugin | OpenCode e2e | Rewrote the adapter to the v2 `id` + `setup` + `ctx.tool.hook` contract; v1 file kept for older versions |
| OpenCode v2 `ctx.directory` is undefined | OpenCode probe | Use `ctx.location.directory` |
| Claude hooks used `ratchet` from PATH | Claude e2e | Installer writes the absolute `node ratchet.mjs guard` command |
| Claude sent the Go key as a bearer token | Claude smoke test | Use `ANTHROPIC_API_KEY` (x-api-key), not `ANTHROPIC_AUTH_TOKEN` |
| `.env` deny did not match `.ENV` on a case-insensitive filesystem | Stress matrix | Match deny entries case-insensitively; keep scope exact |
| A symlink inside the scope wrote outside it | Stress matrix | Resolve real paths before the scope check |
| Two sessions shared the global current contract | Stress matrix and route test | Resolve the contract by session, then fall back to a manual contract |

## Still manual or untested

- Interactive hook trust: Codex `/hooks` and Claude's trust prompt were bypassed with flags in automation.
- MCP tool classification: unknown tools are allowed and left to CI.
- Subagent tool calls: not exercised in any harness.
- T3 provider loading and the live kill switch were proven once in a real thread. Neither is automated.
- Cursor: no adapter or test.
- Formal verification: not implemented as a check type.

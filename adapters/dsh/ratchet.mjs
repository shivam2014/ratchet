/**
 * DeepSeek Harness (DSH) Cordis adapter for Ratchet.
 *
 * Install at user scope with:
 *   ratchet install --harness dsh --user --yes
 *
 * The installer copies this module to `$DSH_HOME/plugins/ratchet.mjs` and adds one
 * row to `$DSH_HOME/cordis.patch.yml`, which applies to every DSH profile
 * (`acp`, `web`, `headless`, ...), including T3 Code threads running the
 * DeepSeek harness. Like the other Ratchet adapters it is a no-op outside a
 * repository that has `.ratchet/config.json`; the policy itself lives in the
 * `ratchet hook` CLI so every harness gets the same rules.
 *
 * DSH lifecycle mapping:
 *   tools/pre-execute       -> tool.before / delegate.before
 *   tools/post-execute      -> tool.after (post-check feedback)
 *   agent/pre-step          -> prompt.submit (contract brief and routing hint)
 *   agent/turn-stopping     -> turn.stop (steers the agent when checks fail)
 *
 * DSH's `tools/pre-execute` returns a typed allow/deny decision and cannot
 * rewrite tool input, so the optional kernel write fence stays advisory here;
 * `sandbox.required` denies instead of silently skipping it. Every tool call,
 * including MCP-backed T3 tools, passes through pre-execute, so the delegate
 * gate sees T3's `delegate_task` as well as DSH's native `subagent` tools.
 */
import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import fs from "node:fs";
import path from "node:path";

export const name = "ratchet";
export const inject = ["tools", "workingDirectory"];

const WRITE = new Set(["write", "edit", "patch", "multiedit", "apply_patch", "notebookedit", "str_replace"]);
const BASH = new Set(["bash", "shell", "exec", "run"]);
const READ = new Set(["read", "grep", "glob", "list", "webfetch", "websearch", "fetch", "ls"]);
const TARGET_KEYS = ["filePath", "file_path", "path", "file", "target"];
const PATCH_LINE = /^(?:MUST FIX|FIX|BLOCKER|HIGH|MEDIUM|LOW|\d+[.)]\s+[`*_a-z0-9/.-]+\.(?:js|mjs|cjs|ts|tsx|jsx|html|py|css|md|sh):\d+)/i;
const RESEARCH = /\b(read the (code|files|diff|repo)|verify (this|the finding|it|yourself)|check (this|it) yourself|your (local )?(research|context)|before you (write|implement|decide)|investigate)\b/i;
const DISAGREE = /\b(if you (find|think|see|disagree)|propose|push back|take your (own )?approach|what (i|we) missed|your recommendation|if the finding is wrong|challenge|disagree)\b/i;

function isPlainObject(value) {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/**
 * The OpenCode peer-brief guard, carried in the DSH adapter too so a T3 thread
 * on the DeepSeek harness gets the same protection even outside a Ratchet repo.
 *
 * @param {string} prompt
 * @returns {{ok: boolean, reason?: string}}
 */
export function checkPeerBrief(prompt) {
  const text = String(prompt ?? "").trim();
  if (!text) return { ok: false, reason: "The subagent brief is empty." };
  const lines = text.split("\n").map((line) => line.trim()).filter(Boolean);
  const patchLines = lines.filter((line) => PATCH_LINE.test(line)).length;
  if (patchLines < 2) return { ok: true };
  const missing = [];
  if (!RESEARCH.test(text)) missing.push("ask the agent to read and verify the code itself");
  if (!DISAGREE.test(text)) missing.push("ask for its proposed approach and what you may have missed");
  if (!missing.length) return { ok: true };
  return {
    ok: false,
    reason: `This reads as a patch list. Rewrite it as a peer brief: ${missing.join("; ")}. ` +
      "The agent has local context and can disagree with evidence.",
  };
}

function resolveBin() {
  if (process.env.RATCHET_BIN) return process.env.RATCHET_BIN;
  const home = process.env.HOME || process.env.USERPROFILE || "";
  const names = process.platform === "win32" ? ["ratchet.cmd", "ratchet.exe", "ratchet"] : ["ratchet"];
  for (const name of names) {
    const local = path.join(home, ".local", "bin", name);
    if (fs.existsSync(local)) return local;
  }
  return "ratchet";
}

function toolKind(name) {
  const lower = String(name || "").toLowerCase();
  if (BASH.has(lower)) return "bash";
  if (WRITE.has(lower)) return "write";
  if (READ.has(lower)) return "read";
  return "other";
}

/** Map DSH native and T3 MCP delegate tool names onto Ratchet's brief reader. */
function delegateKind(name) {
  const lower = String(name || "").toLowerCase();
  if (lower.includes("delegate_task")) return "delegate_task";
  if (lower === "subagent" || lower === "subagent_fork" || lower.includes("subagent")) return "subagent";
  return null;
}

function isFile(p) {
  try {
    return fs.statSync(p).isFile();
  } catch {
    return false;
  }
}

/** Nearest ancestor with a `.git` entry. A worktree's `.git` is a file. */
function repoBoundary(start) {
  let dir = path.resolve(start || process.cwd());
  if (isFile(dir)) dir = path.dirname(dir);
  for (;;) {
    if (fs.existsSync(path.join(dir, ".git"))) return dir;
    const parent = path.dirname(dir);
    if (parent === dir) return null;
    dir = parent;
  }
}

/** The main checkout for a git worktree, or the repo itself. */
function mainCheckout(repo) {
  const dotgit = path.join(repo, ".git");
  try {
    if (fs.statSync(dotgit).isDirectory()) return repo;
  } catch {
    return null;
  }
  let text = "";
  try {
    text = fs.readFileSync(dotgit, "utf8");
  } catch {
    return null;
  }
  const match = /^gitdir:\s*(.+)$/m.exec(text);
  if (!match) return null;
  const parts = path.resolve(repo, match[1].trim()).split(/[\\/]+/);
  const at = parts.lastIndexOf(".git");
  if (at <= 0 || parts[at + 1] !== "worktrees" || !parts[at + 2]) return null;
  return parts.slice(0, at).join(path.sep) || path.sep;
}

/** Walk up from a file or directory to the nearest ratchet-enabled repo. */
function findRepoRoot(start) {
  const repo = repoBoundary(start);
  let dir = path.resolve(start || process.cwd());
  if (isFile(dir)) dir = path.dirname(dir);
  for (;;) {
    if (fs.existsSync(path.join(dir, ".ratchet", "config.json"))) return dir;
    if (repo && dir === repo) {
      const main = mainCheckout(repo);
      const inherited = main && main !== repo && fs.existsSync(path.join(main, ".ratchet", "config.json"));
      return inherited ? repo : null;
    }
    const parent = path.dirname(dir);
    if (parent === dir) return null;
    dir = parent;
  }
}

/** Every path a call may touch, resolved against the session directory. */
function targetsOf(tool, args, base) {
  const out = [];
  for (const key of TARGET_KEYS) {
    if (typeof args[key] === "string" && args[key]) out.push(path.resolve(base, args[key]));
  }
  if (Array.isArray(args.files)) {
    for (const file of args.files) {
      if (typeof file === "string" && file) out.push(path.resolve(base, file));
    }
  }
  if (tool === "bash") {
    const command = String(args.command ?? "");
    const workdir = args.workdir || args.cwd || args.directory;
    const shellStart = typeof workdir === "string" && workdir ? path.resolve(base, workdir) : base;
    const home = process.env.HOME || process.env.USERPROFILE || "";

    const re = /(?:^|[\s;&|])cd\s+("[^"]+"|'[^']+'|[^\s;&|]+)/g;
    let match;
    while ((match = re.exec(command)) !== null) {
      let target = match[1].replace(/^["']|["']$/g, "");
      if (target === "~") target = home;
      else if (target.startsWith("~/")) target = path.join(home, target.slice(2));
      out.push(path.resolve(shellStart, target));
    }

    if (typeof workdir === "string" && workdir) out.push(path.resolve(base, workdir));
    for (const token of command.split(/[\s;&|()<>]+/)) {
      const cleaned = token.replace(/^["']|["']$/g, "");
      if (cleaned.startsWith("/")) out.push(cleaned);
      else if (cleaned.startsWith("~/")) out.push(path.join(home, cleaned.slice(2)));
    }
  }
  return out;
}

function rootFor(tool, args, base) {
  const targets = targetsOf(tool, args, base);
  const roots = targets
    .map((target) => findRepoRoot(target))
    .filter(Boolean);
  const live = (root) => Boolean(root) && fs.existsSync(path.join(root, ".ratchet", "current"));
  const gitRepo = (root) => Boolean(root) && fs.existsSync(path.join(root, ".git"));
  const ungatedRepo = targets.some((target) => {
    const repo = repoBoundary(target);
    return Boolean(repo) && !fs.existsSync(path.join(repo, ".ratchet", "config.json"));
  });

  if (tool !== "write") {
    const firstTarget = targets[0];
    if (firstTarget && !findRepoRoot(firstTarget) && repoBoundary(firstTarget)) return null;
    const first = roots[0];
    if (first && (gitRepo(first) || live(first))) return first;
    const baseRoot = findRepoRoot(base);
    if (baseRoot && (gitRepo(baseRoot) || live(baseRoot))) return baseRoot;
    return null;
  }

  const repoRoots = roots.filter(gitRepo);
  if (repoRoots.length) {
    const liveRepo = repoRoots.find(live);
    return liveRepo ?? repoRoots[0];
  }
  if (ungatedRepo) return null;

  const baseRoot = findRepoRoot(base);
  if (live(baseRoot)) return baseRoot;
  const liveRoot = roots.find(live);
  if (liveRoot) return liveRoot;
  return null;
}

function delegateRootFor(base, args) {
  const bases = [];
  if (typeof args.cwd === "string" && args.cwd) bases.push(path.resolve(base, args.cwd));
  if (typeof args.workdir === "string" && args.workdir) bases.push(path.resolve(base, args.workdir));
  bases.push(base || process.cwd());
  for (const candidate of [...new Set(bases.filter(Boolean))]) {
    const root = rootFor("delegate", args, candidate);
    if (root) return root;
  }
  return null;
}

function textFromContent(content) {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  return content
    .filter((block) => block && block.type === "text" && typeof block.text === "string")
    .map((block) => block.text)
    .join("\n");
}

function userMessage(text) {
  return {
    id: randomUUID(),
    role: "user",
    content: [{ type: "text", text }],
    source: { kind: "ratchet" },
  };
}

function agentSessionId(agent) {
  const value = agent?.session?.id ?? agent?.id;
  return value === undefined || value === null ? "unknown" : String(value);
}

function isSubagent(agent) {
  const header = agent?.session?.header;
  if (!header) return false;
  if (header.origin === "subagent") return true;
  return typeof header.delegationDepth === "number" && header.delegationDepth > 0;
}

async function cwdFor(ctx, agent, signal) {
  try {
    if (agent && typeof ctx.workingDirectory?.ensure === "function") {
      return await ctx.workingDirectory.ensure(agent, signal);
    }
  } catch {
    // Fall back to the session header or process directory below.
  }
  return agent?.session?.header?.cwd || process.cwd();
}

/** Run one normalized Ratchet hook event. Async so concurrent tool calls do not serialize. */
function runHook(payload, cwd) {
  const bin = resolveBin();
  return new Promise((resolve) => {
    const child = spawn(bin, ["hook"], {
      cwd,
      shell: process.platform === "win32",
      stdio: ["pipe", "pipe", "pipe"],
    });
    let stdout = "";
    let stderr = "";
    child.stdout.setEncoding("utf8");
    child.stderr.setEncoding("utf8");
    child.stdout.on("data", (chunk) => {
      stdout += chunk;
    });
    child.stderr.on("data", (chunk) => {
      stderr += chunk;
    });
    child.on("error", (error) => {
      resolve({ error: `cannot run "${bin}": ${error.message}`, decision: null, status: null, stderr: "" });
    });
    child.on("close", (status) => {
      let decision = null;
      try {
        decision = JSON.parse(stdout || "{}");
      } catch {
        decision = null;
      }
      resolve({ error: null, decision, status, stderr: stderr.trim() });
    });
    child.stdin.on("error", () => {});
    child.stdin.end(JSON.stringify(payload));
  });
}

function payloadFor(type, tool, exec, args, root) {
  return {
    type,
    harness: "dsh",
    session_id: agentSessionId(exec?.agent),
    agent: null,
    tool,
    input: args,
    cwd: root,
    ...(type === "tool.after" ? { result: { ok: exec?.__resultOk !== false } } : {}),
  };
}

/**
 * One guard call, one deny path. Fail closed: only an exit-0 response that
 * explicitly allows the call opens the door; a crash, a deny, or unparseable
 * output blocks and the reason reaches the model.
 */
async function decide(type, tool, exec, args, root) {
  const result = await runHook(payloadFor(type, tool, exec, args, root), root);
  if (result.error) return { deny: { kind: "deny", reason: `[ratchet] ${result.error}` } };
  if (result.status === 0 && result.decision?.allow === true) return { allow: true, decision: result.decision };
  const detail = result.decision?.reason ?? result.stderr.replace(/^\[ratchet\]\s*/, "");
  const reason = detail || (result.status === 0 ? "guard returned no decision" : `guard exited ${result.status} without a decision`);
  return { deny: { kind: "deny", reason: `[ratchet] ${reason}` } };
}

export function apply(ctx) {
  const seenPrompts = new Set();

  ctx.on("tools/pre-execute", async (exec, next) => {
    const rawName = String(exec?.name ?? "");
    const args = isPlainObject(exec?.arguments) ? exec.arguments : {};
    const base = await cwdFor(ctx, exec?.agent, exec?.signal);

    const delegate = delegateKind(rawName);
    if (delegate) {
      const brief = args.task ?? args.prompt ?? args.instructions ?? "";
      const verdict = checkPeerBrief(brief);
      if (!verdict.ok) return { kind: "deny", reason: `[peer-brief] ${verdict.reason}` };

      // A delegate has no target path. Prefer its explicit cwd/workdir, then the
      // session directory, and stay out when no Ratchet repo resolves.
      const root = delegateRootFor(base, args);
      if (!root) return next();
      const verdictHook = await decide("delegate.before", delegate, exec, args, root);
      if (verdictHook.deny) return verdictHook.deny;
      return next();
    }

    const tool = toolKind(rawName);
    if (tool === "read" || tool === "other") return next();

    const root = rootFor(tool, args, base);
    if (!root) return next();

    // Bootstrapping a contract is how an idle repo leaves the idle state.
    if (
      tool === "bash" &&
      !fs.existsSync(path.join(root, ".ratchet", "current")) &&
      /(?:^|[\s;&|()])ratchet\s+(?:task\s+start|init)\b/.test(String(args.command ?? ""))
    ) return next();

    const verdictHook = await decide("tool.before", tool, exec, args, root);
    if (verdictHook.deny) return verdictHook.deny;
    return next();
  });

  ctx.on("tools/post-execute", async (exec, result, next) => {
    const decision = await next();
    const rawName = String(exec?.name ?? "");
    if (delegateKind(rawName)) return decision;
    const tool = toolKind(rawName);
    if (tool !== "write" && tool !== "bash") return decision;

    const args = isPlainObject(exec?.arguments) ? exec.arguments : {};
    const base = await cwdFor(ctx, exec?.agent, exec?.signal);
    const root = rootFor(tool, args, base);
    if (!root) return decision;

    const out = await runHook({
      type: "tool.after",
      harness: "dsh",
      session_id: agentSessionId(exec?.agent),
      agent: null,
      tool,
      input: args,
      cwd: root,
      result: { ok: result?.isError !== true },
    }, root);
    if (out.error) return decision;
    const context = typeof out.decision?.context === "string" ? out.decision.context.trim() : "";
    if (!context) return decision;

    const current = decision ?? { kind: "accept" };
    if (current.kind === "accept" || current.kind === "block") {
      return { ...current, additionalContexts: [...(current.additionalContexts ?? []), userMessage(context)] };
    }
    return current;
  });

  ctx.on("agent/pre-step", async (payload, next) => {
    const decision = await next();
    if (!decision || decision.kind === "reject") return decision;
    const { agent, messages, signal } = payload;
    if (!agent || isSubagent(agent) || signal?.aborted) return decision;

    const prompts = [];
    for (const message of messages ?? []) {
      if (!message || message.role !== "user" || message.source?.kind !== "user") continue;
      if (seenPrompts.has(message.id)) continue;
      const text = textFromContent(message.content).trim();
      if (!text) continue;
      seenPrompts.add(message.id);
      prompts.push(text);
    }
    if (!prompts.length) return decision;

    const cwd = await cwdFor(ctx, agent, signal);
    if (!findRepoRoot(cwd)) return decision;

    const out = await runHook({
      type: "prompt.submit",
      harness: "dsh",
      session_id: agentSessionId(agent),
      prompt: prompts.join("\n\n"),
      cwd,
    }, cwd);
    if (out.error) return decision;
    const context = typeof out.decision?.context === "string" ? out.decision.context.trim() : "";
    if (!context) return decision;
    if (decision.messages.some((message) => textFromContent(message.content).includes(context))) return decision;
    return { ...decision, messages: [...decision.messages, userMessage(context)] };
  });

  ctx.on("agent/turn-stopping", async ({ agent, signal }) => {
    if (!agent || signal?.aborted) return;
    const cwd = await cwdFor(ctx, agent, signal);
    if (!findRepoRoot(cwd)) return;

    const out = await runHook({
      type: "turn.stop",
      harness: "dsh",
      session_id: agentSessionId(agent),
      cwd,
    }, cwd);
    if (out.error || out.decision?.allow !== false) return;
    const reason = out.decision.reason || out.stderr.replace(/^\[ratchet\]\s*/, "") || "verification failed";
    if (typeof agent.steer === "function") {
      agent.steer(userMessage(`[ratchet] ${reason}`));
    }
  });
}

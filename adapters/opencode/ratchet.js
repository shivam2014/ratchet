/**
 * OpenCode 2.x adapter. Install as .opencode/plugins/ratchet.js with:
 * ratchet install --harness opencode --project --yes
 *
 * The installed OpenCode runtime (2.1.x, including the service T3 Code uses)
 * loads a plugin module that exports a default definition with an `id` and a
 * `setup` function. `setup` registers tool hooks through `ctx.tool.hook`;
 * throwing from `execute.before` aborts the call and returns the error to the
 * model.
 *
 * T3 Code hosts every thread in one OpenCode instance whose directory is the
 * app workspace (often $HOME). Resolving the repo from `ctx.directory` alone
 * therefore guards nothing in T3: the home directory has no `.ratchet`, so the
 * plugin no-ops on every call. Resolve the repo from each call's target path
 * or workdir instead.
 *
 * A repo counts as ratchet-enabled when it has `.ratchet/config.json`, not only
 * when a contract is live. That way a write in an idle ratchet repo reaches the
 * guard and is denied with "No active task contract" instead of slipping
 * through until the next `task start`.
 *
 * MCP tools may bypass this hook in some OpenCode versions, so CI and git
 * remain the authority. A subagent call is checked before the child session
 * exists: the guard sees the brief, so a delegated task cannot be a patch list
 * with no walls.
 */
import { spawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";

const WRITE = new Set(["write", "edit", "patch", "multiedit", "apply_patch", "notebookedit", "str_replace"]);
const BASH = new Set(["bash", "shell", "exec", "run"]);
const READ = new Set(["read", "grep", "glob", "list", "webfetch", "websearch", "fetch", "ls"]);
const DELEGATE = new Set(["subagent", "delegate_task"]);
const TARGET_KEYS = ["filePath", "file_path", "path", "file", "target"];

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

/**
 * The main checkout for a git worktree, or the repo itself. A worktree's
 * `.git` file names `<main>/.git/worktrees/<name>`; a submodule names
 * `<main>/.git/modules/<name>` and is its own repo, not a worktree.
 */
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

/**
 * Walk up from a file or directory to the nearest ratchet-enabled repo, but
 * never past that repo's boundary. A worktree with no `.ratchet` of its own is
 * gated only when its main checkout is configured; it must never inherit
 * `$HOME/.ratchet` from a user-level contract.
 */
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

    // `cd` is the command's real cwd. It must outrank a broader session
    // workdir, otherwise a home contract wins over `cd ~/repo && git commit`.
    const re = /(?:^|[\s;&|])cd\s+("[^"]+"|'[^']+'|[^\s;&|]+)/g;
    let match;
    while ((match = re.exec(command)) !== null) {
      let target = match[1].replace(/^["']|["']$/g, "");
      if (target === "~") target = home;
      else if (target.startsWith("~/")) target = path.join(home, target.slice(2));
      out.push(path.resolve(shellStart, target));
    }

    if (typeof workdir === "string" && workdir) out.push(path.resolve(base, workdir));
    // Commands often carry absolute paths (`node /repo/script.mjs`,
    // `> /repo/out.txt`) without a workdir. Treat each as a candidate root.
    for (const token of command.split(/[\s;&|()<>]+/)) {
      const cleaned = token.replace(/^["']|["']$/g, "");
      if (cleaned.startsWith("/")) out.push(cleaned);
      else if (cleaned.startsWith("~/")) out.push(path.join(home, cleaned.slice(2)));
    }
  }
  return out;
}

/**
 * The repo this call belongs to: the nearest configured root among its
 * targets, else the session directory. Null means "no ratchet here", the only
 * case a global install stays silent.
 */
function rootFor(tool, args, base) {
  const targets = targetsOf(tool, args, base);
  const roots = targets
    .map((target) => findRepoRoot(target))
    .filter(Boolean);
  const live = (root) => Boolean(root) && fs.existsSync(path.join(root, ".ratchet", "current"));
  const gitRepo = (root) => Boolean(root) && fs.existsSync(path.join(root, ".git"));
  // A target inside a checkout with no `.ratchet` is ungated. It must not fall
  // through to the session's root, which may be a user-level contract.
  const ungatedRepo = targets.some((target) => {
    const repo = repoBoundary(target);
    return Boolean(repo) && !fs.existsSync(path.join(repo, ".ratchet", "config.json"));
  });

  // Bash: the first target is the command's real cwd (`cd` before workdir),
  // so its repo wins even if a broader user-scope root is live. An idle
  // user-scope .ratchet (no .git, no current) is inert: research from $HOME
  // must not be treated as an unstarted code task.
  if (tool !== "write") {
    const firstTarget = targets[0];
    if (firstTarget && !findRepoRoot(firstTarget) && repoBoundary(firstTarget)) return null;
    const first = roots[0];
    if (first && (gitRepo(first) || live(first))) return first;
    const baseRoot = findRepoRoot(base);
    if (baseRoot && (gitRepo(baseRoot) || live(baseRoot))) return baseRoot;
    return null;
  }

  // Writes: a checkout's own contract outranks a user-level one. A file under
  // $HOME may match the home contract while another repo is live; the repo wins
  // because it is the session's actual boundary.
  const repoRoots = roots.filter(gitRepo);
  if (repoRoots.length) {
    const liveRepo = repoRoots.find(live);
    return liveRepo ?? repoRoots[0];
  }

  // Another checkout's unconfigured worktree: no gate, and no home fallback.
  if (ungatedRepo) return null;

  // No repository target. The session's own live root decides first, then a
  // configured user-level ancestor that genuinely owns the path.
  const baseRoot = findRepoRoot(base);
  if (live(baseRoot)) return baseRoot;
  const liveRoot = roots.find(live);
  if (liveRoot) return liveRoot;
  return null;
}

/**
 * Run one guard event. Async, because the host awaits `execute.before`: a
 * spawnSync here serializes every session in one OpenCode instance, so five
 * delegates queue behind each other on one event loop. The protocol is
 * unchanged; only the wait is.
 */
function runHook(payload, cwd) {
  const bin = resolveBin();
  return new Promise((resolve) => {
    const child = spawn(bin, ["hook"], {
      cwd,
      // A .cmd shim cannot be spawned directly on Windows. Node builds the
      // cmd.exe /d /s /c line and quotes the path correctly.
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
    // A hard denial exits before reading stdin; a closed pipe is not an error.
    child.stdin.on("error", () => {});
    child.stdin.end(JSON.stringify(payload));
  });
}

function payloadFor(type, tool, event, args, root) {
  return {
    type,
    harness: "opencode",
    session_id: event.sessionID ?? event.session_id ?? null,
    agent: event.agent ?? null,
    tool,
    input: args,
    cwd: root,
    ...(type === "tool.after" ? { result: { ok: event.isError !== true } } : {}),
  };
}

/**
 * One guard call, one deny path. Fail closed: only an exit-0 response that
 * explicitly allows the call opens the door; a crash, a deny, or unparseable
 * output blocks, and the harness shows the reason to the model.
 */
async function decideOrThrow(type, tool, event, args, root) {
  const result = await runHook(payloadFor(type, tool, event, args, root), root);
  if (result.error) throw new Error(`[ratchet] ${result.error}`);
  if (result.status !== 0 || result.decision?.allow !== true) {
    const detail = result.decision?.reason ?? result.stderr.replace(/^\[ratchet\]\s*/, "");
    const reason = detail || (result.status === 0 ? "guard returned no decision" : `guard exited ${result.status} without a decision`);
    throw new Error(`[ratchet] ${reason}`);
  }
  return result.decision;
}

export default {
  id: "ratchet",
  setup: async (ctx) => {
    const uniquePaths = (values) =>
      [...new Set(values.filter((value) => typeof value === "string" && value))];
    const homes = uniquePaths([
      ctx?.location?.directory,
      ctx?.location?.project?.directory,
      typeof ctx?.worktree === "string" ? ctx.worktree : null,
      typeof ctx?.directory === "string" ? ctx.directory : null,
    ]);
    const fallback = homes[0] ?? process.cwd();

    const baseFor = (event, args) => event.cwd ?? args.workdir ?? fallback;

    /**
     * A delegate has no target path. Prefer the thread's project directory over
     * the app workspace: T3 can root the instance at $HOME and still know the
     * project, and a home-level contract must not decide another repo's brief.
     * The first candidate that resolves a configured repo wins.
     */
    const delegateRootFor = (event, args) => {
      const bases = uniquePaths([
        event.cwd,
        args.workdir,
        ctx?.location?.project?.directory,
        ...homes,
      ]);
      for (const base of bases) {
        const root = rootFor("delegate", args, base);
        if (root) return root;
      }
      return null;
    };

    await ctx.tool.hook("execute.before", async (event) => {
      const name = String(event?.tool ?? "");
      const args = event?.input ?? {};
      const base = baseFor(event, args);

      // A delegate has no target path, so its repo comes from the thread, not
      // from a path in the call. The brief is the input.
      if (DELEGATE.has(name.toLowerCase())) {
        const root = delegateRootFor(event, args);
        if (!root) return;
        await decideOrThrow("delegate.before", name, event, args, root);
        return;
      }

      const tool = toolKind(name);
      if (tool === "read" || tool === "other") return;

      const root = rootFor(tool, args, base);
      // No .ratchet/config.json anywhere in this call's path: another agent's
      // repo, or a plain directory. Stay out of it.
      if (!root) return;

      // Bootstrapping a contract is how an idle repo leaves the idle state.
      // Only allow it while idle: with a live contract, `task start --force`
      // would let one thread abandon another thread's contract.
      if (
        tool === "bash" &&
        !fs.existsSync(path.join(root, ".ratchet", "current")) &&
        /(?:^|[\s;&|()])ratchet\s+(?:task\s+start|init)\b/.test(String(args.command ?? ""))
      ) return;

      const decision = await decideOrThrow("tool.before", tool, event, args, root);

      // 2.x runs the tool with the input returned from execute.before. The
      // runtime's own input-repair plugin rewrites event.input the same way, so
      // assigning the command here is a real rewrite, not a hint.
      const sandbox = decision?.sandbox;
      if (tool === "bash" && sandbox?.enforced === true && typeof sandbox.command === "string" && sandbox.command) {
        if (event.input && typeof event.input === "object") event.input.command = sandbox.command;
        else args.command = sandbox.command;
      }
    });

    try {
      await ctx.tool.hook("execute.after", async (event) => {
        const tool = toolKind(event?.tool);
        if (tool === "read" || tool === "other") return;

        const args = event?.input ?? {};
        const root = rootFor(tool, args, baseFor(event, args));
        if (!root) return;

        const result = await runHook(payloadFor("tool.after", tool, event, args, root), root);
        if (result.error) return;
        if (typeof result.decision?.context === "string" && result.decision.context.trim()) {
          throw new Error(result.decision.context);
        }
      });
    } catch {
      // Older OpenCode builds may not expose execute.after. The before guard
      // and git/CI still work.
    }

    return () => {};
  },
};

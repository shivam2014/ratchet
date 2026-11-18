// @ts-check
/**
 * Per-root contract resolution. A contract governs its own checkout, never a
 * different one that happens to sit under a user-level `.ratchet`.
 *
 * The bug this replaces: the guard walked up from a target until it found any
 * `.ratchet/config.json`. A write to `~/other-repo/web/a.js` therefore climbed
 * past that checkout and landed on `$HOME/.ratchet`, so a home contract for an
 * unrelated directory denied it. A git worktree is the sharpest case: it has a
 * `.git` file, not a directory, and often no `.ratchet` of its own.
 *
 * The rules here:
 *   - a repository boundary is the nearest ancestor with a `.git` entry;
 *   - config is looked up from the target up to that boundary, and no further;
 *   - a repository with no config is ungated, not governed by its parent;
 *   - a worktree whose main checkout is configured is gated, but its state is
 *     worktree-local: it starts ungated until `ratchet init` runs there;
 *   - a path outside every repository (a plain file under `$HOME`) may use the
 *     nearest configured ancestor, because that is genuinely its root.
 */
import fs from "node:fs";
import path from "node:path";

/** True when `p` exists and is a regular file. */
function isFile(p) {
  try {
    return fs.statSync(p).isFile();
  } catch {
    return false;
  }
}

function isDir(p) {
  try {
    return fs.statSync(p).isDirectory();
  } catch {
    return false;
  }
}

/**
 * The main checkout for a git worktree, or the repo itself for a normal
 * checkout. A worktree's `.git` is a file naming `<main>/.git/worktrees/<name>`;
 * submodules name `<main>/.git/modules/<name>`, which is not a worktree.
 */
export function mainCheckout(repo) {
  const dotgit = path.join(repo, ".git");
  if (isDir(dotgit)) return repo;
  let text = "";
  try {
    text = fs.readFileSync(dotgit, "utf8");
  } catch {
    return null;
  }
  const match = /^gitdir:\s*(.+)$/m.exec(text);
  if (!match) return null;
  const gitdir = path.resolve(repo, match[1].trim());
  const parts = gitdir.split(/[\\/]+/);
  const at = parts.lastIndexOf(".git");
  if (at <= 0 || parts[at + 1] !== "worktrees" || !parts[at + 2]) return null;
  return parts.slice(0, at).join(path.sep) || path.sep;
}

/** The directory a path should be resolved from: its own directory when it is a file. */
function startDir(start) {
  const abs = path.resolve(start || process.cwd());
  return isFile(abs) ? path.dirname(abs) : abs;
}

/** The nearest ancestor with a `.git` entry, file or directory. */
export function repoBoundary(start) {
  let dir = startDir(start);
  for (;;) {
    if (fs.existsSync(path.join(dir, ".git"))) return dir;
    const parent = path.dirname(dir);
    if (parent === dir) return null;
    dir = parent;
  }
}

/**
 * The nearest configured root for a path. Never crosses a repository boundary:
 * a worktree without its own config resolves to null, not to the home root —
 * unless its main checkout is configured. Then the worktree is a ratchet repo
 * with no state yet: it is gated, and `ratchet init` arms it locally.
 */
export function configRoot(start) {
  const repo = repoBoundary(start);
  let dir = startDir(start);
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

/**
 * What a path belongs to:
 *   root — the configured root that governs it, or null;
 *   repo — its repository boundary, or null outside git.
 * A path with `repo` set and `root` null is ungated: no contract may claim it.
 */
export function targetRoot(start) {
  return { root: configRoot(start), repo: repoBoundary(start) };
}

/**
 * A user root is the home directory itself, not a checkout. Its contracts
 * fence their own scope; the rest of home is another task's business.
 */
export function isUserRoot(root) {
  const home = process.env.HOME || process.env.USERPROFILE || "";
  if (!home) return false;
  const real = (p) => {
    try {
      return fs.realpathSync(p);
    } catch {
      return path.resolve(p);
    }
  };
  const abs = real(root);
  if (abs !== real(home)) return false;
  return !fs.existsSync(path.join(abs, ".git"));
}

/** True when the root holds an unfinished contract the event can act on. */
function defaultLive(root) {
  return fs.existsSync(path.join(root, ".ratchet", "current"));
}

/**
 * Resolve the root for one hook event.
 *
 * Writes follow their target: a target in another checkout resolves to that
 * checkout's config, or to nothing when that checkout is ungated. Bash and
 * reads follow the workdir, as before.
 *
 * `isLive` lets the caller prefer the root whose contract owns the session
 * when a call names several targets.
 */
export function rootForEvent(event, targets = [], options = {}) {
  const cwd = event?.input?.workdir || event?.cwd || process.cwd();
  const isLive = typeof options.isLive === "function" ? options.isLive : defaultLive;
  if (!targets.length) return configRoot(cwd);

  const resolved = targets.map((target) => {
    const abs = path.isAbsolute(String(target)) ? String(target) : path.resolve(cwd, String(target));
    return targetRoot(abs);
  });

  // A target inside a checkout is governed by that checkout, never by a
  // user-level ancestor. A live contract in the target's own root wins.
  const inRepo = resolved.filter((entry) => entry.repo && entry.root);
  const liveRepo = inRepo.find((entry) => isLive(entry.root));
  if (liveRepo) return liveRepo.root;
  if (inRepo.length) return inRepo[0].root;

  // Every target sits in a checkout that has no ratchet config. Do not lend it
  // the session's contract: that is the home-gate bug.
  if (resolved.some((entry) => entry.repo && !entry.root)) return null;

  // No target is in a repository (a plain file under $HOME). The session's own
  // live root decides first, then a configured ancestor that owns the path.
  const fromCwd = configRoot(cwd);
  if (fromCwd && isLive(fromCwd)) return fromCwd;
  const configured = resolved.filter((entry) => entry.root);
  const live = configured.find((entry) => isLive(entry.root));
  if (live) return live.root;
  return configured[0]?.root ?? null;
}

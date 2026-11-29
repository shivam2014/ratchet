// @ts-check
/**
 * Coarse shell classifier. It answers one question: does this command mutate
 * files, and which paths does it name? It is deliberately conservative on
 * intent and honest about what it cannot resolve. The pi adapter can swap in
 * the mature classifier from the orchestrator extension.
 */
import path from "node:path";
import { parseCommands } from "./shell-commands.mjs";
import { WINDOWS_HARD_RULES, classifyWindows, isWindowsAbsolutePath } from "./classify-windows.mjs";

const HARD_RULES = {
  "rm-root": { why: "recursive delete of root or home", approvable: false },
  "force-push": { why: "force push", approvable: true },
  "hard-reset": { why: "hard reset destroys uncommitted work", approvable: true },
  "git-clean": { why: "git clean deletes untracked files", approvable: true },
  sudo: { why: "privilege escalation", approvable: false },
  mkfs: { why: "filesystem format", approvable: false },
  "dd-device": { why: "raw device write", approvable: false },
  "chmod-root": { why: "world-writable root", approvable: false },
  "guard-state": { why: "guard-state mutation", approvable: false },
  // Reinstalling the adapter is how a guard fix ships. It writes outside the
  // repo, so it is not a normal task write: a human approves it for one
  // contract. Uninstalling or disabling the guard stays unapprovable.
  "guard-install": { why: "guard install", approvable: true },
  "forced-start": { why: "a forced start would abandon a live contract", approvable: false },
  "no-verify": { why: "commit hook bypass", approvable: false },
  "hooks-path": { why: "hook path override", approvable: false },
  eval: { why: "eval hides the command", approvable: false },
  ...WINDOWS_HARD_RULES,
};

/** Operational rules a human may approve for one contract, on the record. */
export const APPROVABLE_RULES = new Set(
  Object.entries(HARD_RULES)
    .filter(([, meta]) => meta.approvable)
    .map(([id]) => id),
);

function hardRule(id) {
  return { id, ...HARD_RULES[id] };
}

function baseName(word) {
  return String(word).split("/").pop() || "";
}

/** Skip git global options so `git -C repo push --force` is still a push. */
function gitSub(args) {
  let i = 0;
  while (i < args.length && args[i].startsWith("-")) {
    const flag = args[i];
    if (flag === "-C" || flag === "--git-dir" || flag === "--work-tree") {
      i += 2;
      continue;
    }
    if (flag === "-c") {
      i += 2;
      continue;
    }
    if (flag === "--") {
      i += 1;
      break;
    }
    i += 1;
  }
  return { sub: args[i], rest: args.slice(i + 1) };
}

/** Hard policy is about the command that runs, not the bytes around it. */
function hardRuleFor(argv) {
  if (!argv.length) return null;
  const cmd = baseName(argv[0]);
  const args = argv.slice(1);

  if (cmd === "sudo") return hardRule("sudo");
  if (cmd === "mkfs" || cmd.startsWith("mkfs.")) return hardRule("mkfs");
  if (cmd === "eval") return hardRule("eval");
  if (cmd === "dd" && args.some((arg) => arg.startsWith("of=/dev/"))) return hardRule("dd-device");
  if (cmd === "chmod" && args.includes("777") && args.includes("/")) return hardRule("chmod-root");

  if (cmd === "rm") {
    const flags = args.filter((arg) => arg.startsWith("-") && !arg.startsWith("--"));
    const recursive = flags.some((flag) => flag.includes("r") || flag.includes("R"));
    const force = flags.some((flag) => flag.includes("f"));
    const rootTarget = args.some((arg) => !arg.startsWith("-") && ["/", "/*", "~", "$HOME"].includes(arg));
    if (recursive && force && rootTarget) return hardRule("rm-root");
  }

  if (cmd === "git") {
    const { sub, rest } = gitSub(args);
    if (sub === "push") {
      // `--force-with-lease` and a `+refspec` rewrite history exactly like
      // `--force`; they are not a bypass of the approval rule.
      const force = rest.some(
        (arg) =>
          arg === "--force" ||
          arg === "-f" ||
          arg === "--force-if-includes" ||
          arg.startsWith("--force-with-lease") ||
          arg.startsWith("+"),
      );
      if (force) return hardRule("force-push");
    }
    if (sub === "reset" && rest.includes("--hard")) return hardRule("hard-reset");
    if (sub === "clean" && rest.some((arg) => arg === "--force" || /^-[A-Za-z]*f/.test(arg))) return hardRule("git-clean");
    if (sub === "commit" && rest.includes("--no-verify")) return hardRule("no-verify");
    if (sub === "config") {
      const readOnly = rest.some((arg) => CONFIG_READ_FLAGS.has(arg));
      if (!readOnly && rest.some((arg) => arg === "core.hooksPath" || arg.startsWith("core.hooksPath="))) {
        return hardRule("hooks-path");
      }
    }
  }

  if (cmd === "ratchet" || cmd === "ratchet.mjs") {
    const sub = args[0];
    const help = args.some((arg) => arg === "--help" || arg === "-h");
    // Reading help is not a mutation. `install --help` used to be reported as
    // guard-state tampering, which is both wrong and unactionable.
    if (!help && ["disable", "uninstall", "init"].includes(sub)) return hardRule("guard-state");
    // A reinstall is how the adapter picks up a fix, but it writes outside the
    // repo. Make it approvable per contract; --dry-run writes nothing.
    if (!help && sub === "install" && !args.includes("--dry-run")) return hardRule("guard-install");
    // A plain start is left to the CLI, which names the live contract and the
    // way out. Only forcing a start can abandon another thread's contract.
    if (sub === "task" && args[1] === "start" && args.includes("--force") && !args.includes("--help")) {
      return hardRule("forced-start");
    }
  }

  return null;
}

const SHELLS = new Set(["bash", "sh", "zsh", "dash", "ksh"]);
const WRAPPERS = new Set(["env", "command", "nohup", "time"]);

const INLINE_INTERPRETERS = new Set(["python", "python3", "node", "ruby", "php", "bun", "deno"]);
const INLINE_FLAGS = new Set(["-c", "-e", "--eval", "-p", "--print", "eval"]);

/** A payload read from stdin is as opaque as `-e`: it names no paths. */
function readsStdin(tokens, segment, cmd) {
  if (tokens.includes("-")) return true;
  if (/<<-?\s*['"]?[A-Za-z_]/.test(segment)) return true;
  if (SHELLS.has(cmd) && tokens.includes("-s")) return true;
  return false;
}

const WRITE_VERBS = new Set([
  "rm", "rmdir", "mv", "cp", "install", "mkdir", "touch", "truncate",
  "dd", "tee", "chmod", "chown", "ln", "patch", "unzip", "tar", "rsync",
]);

const GIT_WRITE = new Set([
  "add", "rm", "mv", "checkout", "restore", "reset", "clean", "merge",
  "rebase", "cherry-pick", "commit", "stash", "apply", "am",
]);

const PKG_WRITE = /^(?:npm|pnpm|yarn|bun)$/;
const PKG_WRITE_SUB = new Set(["install", "i", "add", "remove", "rm", "uninstall", "update", "upgrade", "link", "publish"]);
const SCRIPT_FILE = /\.(?:[cm]?js|jsx|tsx?|py|rb|php|pl|sh|bash)\b/i;
// `git config --get` reads a value; only a write can change the hook path.
const CONFIG_READ_FLAGS = new Set([
  "--get", "--get-all", "--get-regexp", "--list", "-l",
  "--show-origin", "--show-scope", "--name-only", "--null",
]);

const VALUE_FLAGS = new Set(["-m", "--message", "-e", "--expression", "-C", "--directory"]);

function splitSegments(command) {
  const segments = [];
  let current = "";
  let quote = null;
  for (let i = 0; i < command.length; i++) {
    const ch = command[i];
    if (quote) {
      current += ch;
      if (ch === quote && command[i - 1] !== "\\") quote = null;
      continue;
    }
    if (ch === "'" || ch === '"') {
      quote = ch;
      current += ch;
      continue;
    }
    if (ch === "\n" || ch === ";") {
      segments.push(current);
      current = "";
      continue;
    }
    if ((ch === "&" && command[i + 1] === "&") || (ch === "|" && command[i + 1] === "|") || ch === "|") {
      segments.push(current);
      current = "";
      if (command[i + 1] === ch) i++;
      continue;
    }
    current += ch;
  }
  segments.push(current);
  return segments.map((s) => s.trim()).filter(Boolean);
}

function tokenize(segment) {
  const tokens = [];
  let current = "";
  let quote = null;
  const flush = () => {
    if (current) tokens.push(current);
    current = "";
  };
  for (let i = 0; i < segment.length; i++) {
    const ch = segment[i];
    if (quote) {
      if (ch === quote && segment[i - 1] !== "\\") quote = null;
      else current += ch;
      continue;
    }
    if (ch === "'" || ch === '"') {
      quote = ch;
      continue;
    }
    if (/\s/.test(ch)) {
      flush();
      continue;
    }
    current += ch;
  }
  flush();
  return tokens;
}

function redirectTargets(segment) {
  const out = [];
  const re = /(?:^|\s)\d*(?:>>?|&>)\s*([^\s;&|]+)/g;
  for (const m of segment.matchAll(re)) {
    const target = m[1];
    if (!target || target === "/dev/null" || /^&\d$/.test(target) || target === "&1" || target === "&2") continue;
    out.push(target);
  }
  return out;
}

function operands(tokens, start) {
  const out = [];
  let skip = false;
  for (let i = start; i < tokens.length; i++) {
    const t = tokens[i];
    if (skip) { skip = false; continue; }
    if (t === "--") continue;
    // Redirect tokens are not operands: `rm -rf build 2>/dev/null` names one
    // path, not two, and `2>/dev/null` is never in scope.
    if (/^\d*(?:>>?|&>)/.test(t)) continue;
    if (t.startsWith("-")) {
      if (VALUE_FLAGS.has(t)) skip = true;
      const eq = t.indexOf("=");
      if (eq > 0 && t.startsWith("--")) out.push(t.slice(eq + 1));
      continue;
    }
    if (t === ">" || t === ">>") { i++; continue; }
    if (t === "|" || t === "&&" || t === "||") break;
    out.push(t);
  }
  return out;
}

function cleanPath(p) {
  const v = String(p || "").trim().replace(/^['"]+|['"]+$/g, "");
  if (!v || v === "-" || v.startsWith("$") || v.startsWith("&")) return null;
  if (/^[a-z][a-z0-9+.-]*:\/\//i.test(v)) return null;
  return v;
}

/** Fold a recursively classified inner command into the outer result. */
function merge(result, inner, dir = null, origin = null) {
  result.write = result.write || inner.write;
  result.inline = result.inline || inner.inline;
  result.deploy = result.deploy || inner.deploy;
  result.unresolved = result.unresolved || inner.unresolved;
  for (const p of inner.paths) {
    const windowsAbsolute = isWindowsAbsolutePath(p);
    result.paths.push(dir && !windowsAbsolute && !path.isAbsolute(p) ? path.posix.join(dir, p) : p);
  }
  // An inner classifier reports its own segments. The outer piece that carried
  // the nested command is the useful provenance for a top-level denial.
  for (const entry of inner.pathSegments ?? []) {
    if (!entry?.path) continue;
    const windowsAbsolute = isWindowsAbsolutePath(entry.path);
    const joined =
      dir && !windowsAbsolute && !path.isAbsolute(entry.path) ? path.posix.join(dir, entry.path) : entry.path;
    result.pathSegments.push({ path: joined, segment: origin ?? entry.segment });
  }
  result.notes.push(...inner.notes);
  if (inner.hardDeny) {
    result.hardDeny = true;
    result.reason = inner.reason;
    if (inner.segment) result.segment = inner.segment;
  }
}

/** File paths named inside a unified diff or `apply_patch` body. */
function patchTargets(text) {
  const out = [];
  for (const line of String(text || "").split("\n")) {
    let match = line.match(/^\*\*\* (?:Update|Add|Delete) File:\s*(.+)$/);
    if (match) {
      out.push(match[1].trim());
      continue;
    }
    match = line.match(/^\+\+\+ b\/(.+)$/);
    if (match) out.push(match[1].trim());
    match = line.match(/^\*\*\* Move to:\s*(.+)$/);
    if (match) out.push(match[1].trim());
  }
  return [...new Set(out)];
}

/**
 * Attach a top-level segment to each path the classifier did not already
 * attribute. A path is only anchored when exactly one segment contains it:
 * guessing the first textual match blamed an earlier `echo lib/a.ts` for a
 * later write. A real origin from the write is always preferred.
 */
function anchorPathSegments(paths, pathSegments, segments) {
  const anchored = new Map();
  for (const entry of pathSegments) {
    if (!entry?.path || !entry.segment) continue;
    if (!anchored.has(entry.path)) anchored.set(entry.path, entry.segment);
  }
  for (const p of paths) {
    if (anchored.has(p)) continue;
    const owners = segments.filter((segment) => segment.includes(p));
    if (owners.length === 1) anchored.set(p, owners[0]);
  }
  return paths.filter((p) => anchored.has(p)).map((p) => ({ path: p, segment: anchored.get(p) }));
}

/**
 * Classify a shell command as a read or a mutation.
 *
 * POSIX parsing is always on. An explicit `cmd`/`powershell` wrapper, a
 * Windows path, or a bare Windows verb on win32 also runs the Windows
 * classifier, and the findings are unioned: either view can report a write or
 * a hard rule.
 *
 * The result also carries `segments`, the shell pieces the line was split
 * into, `segment` when a hard rule names the one piece that tripped it, and
 * `pathSegments`, which maps each written path to the piece that wrote it.
 * That is what makes a compound denial point at the failing half.
 *
 * @param {string} command
 * @param {{ platform?: string, forceWindows?: boolean } | string} [options] platform override; tests pass "win32" on macOS
 */
export function classifyBash(command, options = {}) {
  const text = String(command || "");
  const segments = splitSegments(text);
  const inner = classifyBashInner(text, options);
  return {
    ...inner,
    segments,
    pathSegments: anchorPathSegments(inner.paths, inner.pathSegments ?? [], segments),
  };
}

function classifyBashInner(command, options = {}) {
  const text = String(command || "");
  const opts = typeof options === "string" ? { platform: options } : (options ?? {});
  const platform = opts.platform || process.platform;

  // `cmd /c` and PowerShell payloads get full classification, including the
  // POSIX hard rules that also apply inside them (`cmd /c "git push --force"`).
  const windows = classifyWindows(text, {
    platform,
    // Git Bash is a first-class shell on Windows; do not turn every POSIX
    // command into a Windows one just because the host is win32. A nested
    // cmd/powershell payload does set this explicitly.
    forceWindows: opts.forceWindows ?? false,
    classifyInner: (inner) => classifyBash(inner, { platform: "win32", forceWindows: true }),
  });
  if (windows.hardDeny) {
    return {
      write: true,
      inline: windows.inline,
      paths: windows.paths,
      pathSegments: [],
      hardDeny: true,
      hardRule: windows.hardRule,
      reason: windows.reason,
      segment: text.trim(),
      notes: windows.notes,
    };
  }

  // Bare Windows verbs are only a Windows payload on win32; wrappers, drive
  // paths, and Windows hard rules are unambiguous on any platform.
  const useWindows = windows.detected;
  const result = {
    write: useWindows && windows.write,
    inline: useWindows && windows.inline,
    deploy: Boolean(useWindows && windows.deploy),
    unresolved: false,
    paths: useWindows ? [...windows.paths] : [],
    pathSegments: [],
    hardDeny: false,
    reason: null,
    notes: useWindows ? [...windows.notes] : [],
  };

  // A leading `cd` changes what a later relative operand means. Track it so
  // `cd .git && rm config` is checked as `.git/config`, not `config`.
  let dir = null;
  const addPath = (p, segment = null) => {
    const clean = cleanPath(p);
    if (!clean) return;
    const resolved = dir && !path.isAbsolute(clean) ? path.posix.join(dir, clean) : clean;
    result.paths.push(resolved);
    if (segment) result.pathSegments.push({ path: resolved, segment });
  };

  const parsed = parseCommands(text);
  for (const command of parsed.commands) {
    // `$(...)` is parsed as a nested command, not treated as opaque text.
    for (const innerText of command.substitutions ?? []) {
      const inner = classifyBash(innerText, { platform });
      merge(result, inner, dir);
      if (result.hardDeny) {
        return {
          ...result,
          write: true,
          hardDeny: true,
          hardRule: inner.hardRule,
          reason: inner.reason,
          segment: inner.segment ?? innerText,
        };
      }
    }
    const rule = hardRuleFor(command.argv);
    if (rule) {
      return {
        ...result,
        write: true,
        hardDeny: true,
        hardRule: rule.id,
        reason: rule.why,
        segment: command.argv.join(" "),
      };
    }
  }
  if (parsed.unsupported) {
    // A substitution or an unparseable quote can hide any command. Refuse it
    // instead of guessing what it will do.
    result.write = true;
    result.inline = true;
    result.notes.push(`unresolved shell construct: ${parsed.unsupported}`);
  }

  // Codex can run `apply_patch` through Bash as a heredoc. The patch body names
  // the files, so classify it as one write with those paths instead of letting
  // the heredoc lines fall through as unknown commands.
  if (/(?:^|[;&|]\s*)(?:apply_patch|git\s+apply|patch)\b/.test(text)) {
    const paths = patchTargets(text);
    if (paths.length) {
      return { ...result, write: true, paths, notes: ["patch body"] };
    }
  }

  for (const segment of splitSegments(text)) {
    const targets = redirectTargets(segment);
    if (targets.length) {
      result.write = true;
      for (const t of targets) addPath(t, segment);
    }

    const tokens = tokenize(segment);
    if (!tokens.length) continue;
    let i = 0;
    while (i < tokens.length && /^[A-Za-z_][A-Za-z0-9_]*=/.test(tokens[i])) i++;
    const cmd = tokens[i]?.replace(/^\(+/, "");
    if (!cmd) continue;

    if (cmd === "cd") {
      const target = operands(tokens, i + 1)[0];
      if (!target) {
        dir = process.env.HOME || path.sep;
      } else if (target === "-" || target.startsWith("$")) {
        // The previous directory or a variable is not resolvable. Resolve
        // later relative paths against the filesystem root so they fall
        // outside the repo instead of being silently checked in the repo.
        dir = path.sep;
      } else if (target === "~") {
        dir = process.env.HOME || path.sep;
      } else if (target.startsWith("~/")) {
        dir = path.posix.join(process.env.HOME || path.sep, target.slice(2));
      } else if (target.startsWith("~")) {
        dir = path.sep;
      } else if (path.isAbsolute(target)) {
        dir = target;
      } else {
        dir = dir ? path.posix.join(dir, target) : target;
      }
      continue;
    }

    // A shell wrapper hides the real command from the segment scanner. Recurse
    // into the wrapped command instead of treating the wrapper as a read. A
    // heredoc or `-s` payload has no command to recurse into.
    if (SHELLS.has(cmd)) {
      const args = tokens.slice(i + 1);
      const c = tokens.findIndex((t, idx) => idx > i && /^-[a-zA-Z]*c$/.test(t));
      if (c > 0 && tokens[c + 1] !== undefined) {
        merge(result, classifyBash(tokens.slice(c + 1).join(" "), { platform }), dir, segment);
      } else if (readsStdin(args, segment, cmd)) {
        result.write = true;
        result.inline = true;
        result.notes.push("inline interpreter code may write");
      }
      continue;
    }

    if (WRAPPERS.has(cmd)) {
      let j = i + 1;
      while (j < tokens.length) {
        if (/^[A-Za-z_][A-Za-z0-9_]*=/.test(tokens[j])) { j++; continue; }
        if (tokens[j] === "-u" || tokens[j] === "--unset" || tokens[j] === "-C" || tokens[j] === "--chdir") { j += 2; continue; }
        if (tokens[j].startsWith("-")) { j++; continue; }
        break;
      }
      if (j < tokens.length) merge(result, classifyBash(tokens.slice(j).join(" "), { platform }), dir, segment);
      continue;
    }

    if (cmd === "git") {
      // Skip git global options so `git -C src add a.ts` is classified as a
      // write and the path is rebased onto the -C directory.
      let j = i + 1;
      let base = "";
      while (j < tokens.length && tokens[j].startsWith("-")) {
        const flag = tokens[j];
        if (flag === "-C" || flag === "--git-dir" || flag === "--work-tree") {
          base = tokens[j + 1] ?? base;
          j += 2;
          continue;
        }
        if (flag === "-c") {
          j += 2;
          continue;
        }
        j += 1;
      }
      const sub = tokens[j];
      // `git apply --check` and `--stat` read the patch; they do not write.
      if (sub === "apply" && (tokens.includes("--check") || tokens.includes("--stat"))) continue;
      // A push changes a remote, not this working tree. It is its own
      // operation: a deploy contract pushes; a code contract may push once its
      // checks and scope audit are clean.
      if (sub === "push") {
        result.deploy = true;
        result.notes.push("git push is a deploy operation");
        continue;
      }
      if (sub && GIT_WRITE.has(sub)) {
        result.write = true;
        if (sub === "add" || sub === "rm" || sub === "mv" || sub === "checkout" || sub === "restore") {
          const args = operands(tokens, j + 1);
          for (const arg of args) {
            if (!base || arg.startsWith("/") || arg.startsWith("~")) addPath(arg, segment);
            else addPath(`${base.replace(/\/$/, "")}/${arg}`, segment);
          }
        }
      }
      continue;
    }

    // `bun -e` must be checked before the package-manager branch claims `bun`.
    if (INLINE_INTERPRETERS.has(cmd)) {
      const args = tokens.slice(i + 1);
      const code = args.some((t) => INLINE_FLAGS.has(t)) || (cmd === "php" && args.includes("-r"));
      if (code || readsStdin(args, segment, cmd)) {
        result.write = true;
        result.inline = true;
        result.notes.push("inline interpreter code may write");
        continue;
      }
    }

    // A script file is code the classifier cannot see into. It is not a write
    // by itself, but `done` must be able to name it when changed paths have no
    // matching write event. Inline payloads above are already refused.
    const scriptArgs = tokens.slice(i + 1);
    if (
      scriptArgs.some((t) => SCRIPT_FILE.test(t)) &&
      (INLINE_INTERPRETERS.has(cmd) || SHELLS.has(cmd) || cmd === "perl")
    ) {
      result.unresolved = true;
      result.notes.push("script execution can write; paths are not resolved");
    }
    if (PKG_WRITE.test(cmd) && ["run", "test", "start"].includes(tokens[i + 1])) {
      result.unresolved = true;
      result.notes.push(`${cmd} ${tokens[i + 1]} can write; paths are not resolved`);
    }

    if (PKG_WRITE.test(cmd)) {
      const sub = tokens[i + 1];
      if (sub && PKG_WRITE_SUB.has(sub)) {
        result.write = true;
        result.notes.push(`${cmd} ${sub} mutates build artifacts`);
      }
      continue;
    }

    if (cmd === "sed" || cmd === "perl") {
      if (tokens.includes("-i") || tokens.some((t) => /^(?:-i|--in-place)/.test(t)) || tokens.includes("-pi")) {
        result.write = true;
        const args = operands(tokens, i + 1);
        // The first non-flag argument is the script, not a path.
        const paths = tokens[0] === "sed" || cmd === "sed" ? args.slice(1) : args;
        for (const p of paths) addPath(p, segment);
      } else if (cmd === "perl" && (tokens.some((t) => t === "-e" || t === "--eval") || readsStdin(tokens, segment, cmd))) {
        result.write = true;
        result.inline = true;
        result.notes.push("inline interpreter code may write");
      }
      continue;
    }

    if (cmd === "find") {
      if (tokens.includes("-delete") || tokens.includes("-exec")) {
        result.write = true;
        result.notes.push("find can execute or delete");
      }
      continue;
    }

    if (WRITE_VERBS.has(cmd)) {
      result.write = true;
      const args = operands(tokens, i + 1).map(cleanPath).filter(Boolean);
      if (cmd === "cp" || cmd === "install" || cmd === "rsync" || cmd === "ln" || cmd === "unzip") {
        if (args.length) addPath(args[args.length - 1], segment);
      } else if (cmd === "dd") {
        const of = tokens.find((t) => t.startsWith("of="));
        if (of) addPath(of.slice(3), segment);
      } else if (cmd === "tar") {
        result.notes.push("tar extraction target is not resolved");
      } else {
        for (const p of args) addPath(p, segment);
      }
    }
  }

  result.paths = [...new Set(result.paths.map(cleanPath).filter(Boolean))];
  return result;
}

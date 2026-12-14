// @ts-check
import fs from "node:fs";
import path from "node:path";
import { createHash } from "node:crypto";
import { spawnSync } from "node:child_process";
import { ensureDir, readJson, readText, writeJson, writeText } from "./fsx.mjs";
import { isWindows, opencodeConfigDir, which as platformWhich } from "./platform.mjs";
import { installTrust, isRatchetHookCommand } from "./codex-trust.mjs";

export const ORDER = ["pi", "claude", "opencode", "t3", "codex", "dsh"];

export const LABEL = {
  pi: "pi coding agent",
  claude: "Claude Code",
  opencode: "OpenCode",
  t3: "T3 Code (OpenCode)",
  codex: "Codex CLI",
  dsh: "DeepSeek Harness",
};

/**
 * What a harness's pre-tool hook can do with a bash command. Only the OpenCode
 * hook can rewrite the command, so only there is the kernel fence enforced;
 * everywhere else the profile is advisory and `sandbox.required` denies.
 */
export function fenceCapability(name) {
  return name === "opencode" || name === "t3" ? "enforced" : "advisory";
}

export const DSH_PATCH_START = "# >>> ratchet dsh adapter";
export const DSH_PATCH_END = "# <<< ratchet dsh adapter";
export const DSH_PATCH_ID = "ratchet-dsh";

/** User-level DeepSeek Harness plugin and home patch paths. */
export function dshPaths(home = process.env.HOME || process.env.USERPROFILE || "") {
  const root = process.env.DSH_HOME || path.join(home, ".dsh");
  return {
    root,
    plugin: path.join(root, "plugins", "ratchet.mjs"),
    patch: path.join(root, "cordis.patch.yml"),
  };
}

export function dshPatchBlock(pluginPath) {
  return [
    DSH_PATCH_START,
    "- insert:",
    `    - id: ${DSH_PATCH_ID}`,
    `      name: ${JSON.stringify(pluginPath)}`,
    DSH_PATCH_END,
  ].join("\n");
}

export function which(command, options = {}) {
  return platformWhich(command, options);
}

/**
 * Where a harness's ratchet files live at each scope. These are the paths an
 * installer writes, so detection and staleness use the same map and cannot
 * disagree about what "installed" means.
 */
export function scopePaths(name, root, home = process.env.HOME || process.env.USERPROFILE || "") {
  switch (name) {
    case "opencode":
    case "t3":
      return {
        user: path.join(opencodeConfigDir(home), "plugins", "ratchet.js"),
        project: path.join(root, ".opencode", "plugins", "ratchet.js"),
      };
    case "pi":
      return {
        user: path.join(home, ".pi", "agent", "extensions", "ratchet.ts"),
        project: path.join(root, ".pi", "extensions", "ratchet.ts"),
      };
    case "claude":
      return {
        user: path.join(process.env.CLAUDE_CONFIG_DIR || path.join(home, ".claude"), "settings.json"),
        project: path.join(root, ".claude", "settings.json"),
      };
    case "codex":
      return {
        user: path.join(process.env.CODEX_HOME || path.join(home, ".codex"), "hooks.json"),
        project: path.join(root, ".codex", "hooks.json"),
      };
    case "dsh":
      // DSH loads one home patch for every profile, so the adapter is user-scoped.
      return { user: dshPaths(home).plugin, project: null };
    default:
      return { user: null, project: null };
  }
}

/**
 * Scopes that already carry a ratchet file. A settings file counts only when it
 * mentions ratchet; a plugin copy counts by existing.
 */
export function detectedScopes(name, root, home) {
  const paths = scopePaths(name, root, home);
  if (name === "dsh") {
    const dsh = dshPaths(home);
    const raw = fs.existsSync(dsh.patch) ? readText(dsh.patch, "") : "";
    return fs.existsSync(dsh.plugin) && raw.includes(DSH_PATCH_START) && raw.includes(DSH_PATCH_ID) ? ["user"] : [];
  }
  const present = (file) => {
    if (!file || !fs.existsSync(file)) return false;
    if (name === "claude" || name === "codex") return readText(file, "").includes("ratchet");
    return true;
  };
  return ["user", "project"].filter((scope) => present(paths[scope]));
}

const ADAPTER_FILES = {
  opencode: ["adapters/opencode/ratchet.js", "adapters/opencode/ratchet-v1.js"],
  t3: ["adapters/opencode/ratchet.js", "adapters/opencode/ratchet-v1.js"],
  pi: ["adapters/pi/ratchet.ts"],
  dsh: ["adapters/dsh/ratchet.mjs"],
};

function sha256File(file) {
  try {
    return createHash("sha256").update(fs.readFileSync(file)).digest("hex");
  } catch {
    return null;
  }
}

/** Hashes of the adapter files shipped with this checkout. */
export function bundledAdapterHashes(repoRoot, name) {
  const files = ADAPTER_FILES[name] ?? [];
  const hashes = new Set();
  for (const file of files) {
    const hash = sha256File(path.join(repoRoot, file));
    if (hash) hashes.add(hash);
  }
  return hashes;
}

/**
 * True when an installed copy matches a bundled adapter. A copy matching either
 * OpenCode adapter (v1 or v2) is current, so a bad version probe cannot flag it.
 */
export function isCurrentAdapter(file, repoRoot, name) {
  const hashes = bundledAdapterHashes(repoRoot, name);
  if (!hashes.size) return true;
  const hash = sha256File(file);
  if (!hash) return true;
  return hashes.has(hash);
}

/**
 * Installed adapter copies that no longer match a bundled adapter.
 *
 * Only byte-copied adapters can drift here: Claude and Codex settings are
 * merged in place, so isCurrentAdapter has no hash to compare and treats them
 * as current. One path appears at most once even when two harness names share
 * it (OpenCode and T3 Code), so an update cannot write the same plugin twice
 * or report it twice.
 *
 * The plan is the preview: it reads hashes and never writes a file.
 */
export function planAdapterUpdates(options) {
  const { root, repoRoot } = options;
  const home = options.home ?? (process.env.HOME || process.env.USERPROFILE || "");
  const names = options.names ?? ORDER;
  const plan = [];
  const seen = new Set();
  for (const name of names) {
    const paths = scopePaths(name, root, home);
    for (const scope of detectedScopes(name, root, home)) {
      const file = paths[scope];
      if (!file || seen.has(file)) continue;
      seen.add(file);
      if (isCurrentAdapter(file, repoRoot, name)) continue;
      plan.push({ name, scope, path: file });
    }
  }
  return plan;
}

/**
 * Bring every stale installed adapter copy up to the bundled file.
 *
 * `installHarness` owns the write, so a scope keeps the same skill link and
 * restart warning as a normal install. The manifest is not rewritten: an
 * update replaces bytes at paths it already records, and a copy found only on
 * disk stays a detected copy. A foreign file that installHarness refuses to
 * clobber lands in `skipped` and stays in `plan`, so the caller can name it.
 */
export function updateAdapters(options) {
  const { root, repoRoot } = options;
  const home = options.home ?? (process.env.HOME || process.env.USERPROFILE || "");
  const plan = planAdapterUpdates({ root, repoRoot, home, names: options.names });
  const result = { plan, updated: [], skipped: [], actions: [], warnings: [] };
  const seenWarnings = new Set();
  for (const item of plan) {
    const ctx = {
      root,
      repoRoot,
      home,
      scope: item.scope,
      force: Boolean(options.force),
      dryRun: false,
      actions: [],
      warnings: [],
    };
    installHarness(item.name, ctx);
    result.actions.push(...ctx.actions);
    for (const warning of ctx.warnings) {
      if (seenWarnings.has(warning)) continue;
      seenWarnings.add(warning);
      result.warnings.push(warning);
    }
    if (isCurrentAdapter(item.path, repoRoot, item.name)) result.updated.push(item);
    else result.skipped.push(item);
  }
  return result;
}

export function detectHarnesses(home = process.env.HOME || process.env.USERPROFILE || "") {
  const has = (p) => fs.existsSync(path.join(home, p));
  const opencode = Boolean(
    which("opencode") ||
    has(".config/opencode") ||
    fs.existsSync(opencodeConfigDir(home)),
  );
  return {
    pi: Boolean(which("pi") || has(".pi")),
    claude: Boolean(which("claude") || has(".claude")),
    opencode,
    t3: Boolean(opencode || has(".t3") || process.env.T3_CODE),
    codex: Boolean(which("codex") || has(".codex")),
    dsh: Boolean(which("dsh") || has(".dsh") || process.env.DSH_HOME),
  };
}

export function manifestPath(root) {
  return path.join(root, ".ratchet", "install.json");
}

export function loadManifest(root) {
  return readJson(manifestPath(root), { version: 1, installed: {} });
}

export function saveManifest(root, manifest) {
  writeJson(manifestPath(root), manifest);
}

function isSymlink(p) {
  try {
    return fs.lstatSync(p).isSymbolicLink();
  } catch {
    return false;
  }
}

function ensureDirFor(file) {
  ensureDir(path.dirname(file));
}

function exists(p) {
  return Boolean(fs.lstatSync(p, { throwIfNoEntry: false }));
}

/** Write a file we own. Refuses to clobber a foreign file without --force. */
function ensureOwnedFile(file, content, ctx, marker = "ratchet") {
  const present = exists(file);
  if (present) {
    const old = readText(file, "");
    if (old === content) {
      ctx.actions.push(`unchanged ${file}`);
      return;
    }
    if (!old.includes(marker) && !ctx.force) {
      ctx.actions.push(`skip ${file} (foreign file; --force to replace)`);
      return;
    }
    ctx.actions.push(`update ${file}`);
  } else {
    ctx.actions.push(`create ${file}`);
  }
  if (!ctx.dryRun) {
    ensureDirFor(file);
    writeText(file, content);
  }
}

function ensureSkillLink(skillDir, target, ctx) {
  ensureDir(path.dirname(target));
  if (exists(target)) {
    if (isSymlink(target) && fs.readlinkSync(target) === skillDir) {
      ctx.actions.push(`unchanged ${target}`);
      return;
    }
    if (!ctx.force) {
      ctx.actions.push(`skip ${target} (exists; --force to replace)`);
      return;
    }
    ctx.actions.push(`replace ${target}`);
    if (!ctx.dryRun) fs.rmSync(target, { recursive: true, force: true });
  } else {
    ctx.actions.push(`link ${target}`);
  }
  // Windows directory symlinks need Developer Mode or elevation; a junction
  // gives the same link semantics without that requirement.
  if (!ctx.dryRun) fs.symlinkSync(skillDir, target, isWindows() ? "junction" : "dir");
}

function projectOrUser(ctx, userPath, projectPath) {
  return ctx.scope === "user" ? userPath : path.join(ctx.root, projectPath);
}

function installPi(ctx) {
  const adapter = path.join(ctx.repoRoot, "adapters", "pi", "ratchet.ts");
  const dest = projectOrUser(ctx, path.join(ctx.home, ".pi/agent/extensions/ratchet.ts"), ".pi/extensions/ratchet.ts");
  ensureOwnedFile(dest, readText(adapter, ""), ctx);
  const skill = projectOrUser(ctx, path.join(ctx.home, ".pi/agent/skills/ratchet-mode"), ".pi/skills/ratchet-mode");
  ensureSkillLink(path.join(ctx.repoRoot, "skills", "ratchet-mode"), skill, ctx);
  const browserSkill = projectOrUser(ctx, path.join(ctx.home, ".pi/agent/skills/browser-lease"), ".pi/skills/browser-lease");
  ensureSkillLink(path.join(ctx.repoRoot, "skills", "browser-lease"), browserSkill, ctx);
  ctx.warnings.push("pi: restart the session or run /reload after installing the extension.");
  return [dest, skill, browserSkill];
}

export const CLAUDE_HOOK_EVENTS = [
  { event: "UserPromptSubmit" },
  // Task is the subagent call: the guard sees the brief before the child runs.
  { event: "PreToolUse", matcher: "Write|Edit|MultiEdit|Bash|Task" },
  { event: "PostToolUse", matcher: "Write|Edit|MultiEdit|Bash" },
  { event: "Stop", timeout: 600 },
];

/**
 * One Ratchet handler per event, each in its own group. Codex's trust hash
 * covers exactly one handler, so mixing Ratchet into a shared group would make
 * the hash cover another project's hook too.
 */
export const CODEX_HOOK_EVENTS = [
  { event: "UserPromptSubmit", timeout: 30, statusMessage: "ratchet: injecting contract" },
  {
    event: "PreToolUse",
    matcher: "Bash|apply_patch|Edit|Write",
    timeout: 30,
    statusMessage: "ratchet: checking contract",
  },
  {
    event: "PostToolUse",
    matcher: "Bash|apply_patch|Edit|Write",
    timeout: 30,
    statusMessage: "ratchet: recording result",
  },
  { event: "Stop", timeout: 600, statusMessage: "ratchet: verifying" },
];

function isRatchetClaudeHook(command) {
  return (
    typeof command === "string" &&
    command.includes("ratchet") &&
    (command.includes("hook.mjs") || command.includes("guard"))
  );
}

function isPlainObject(value) {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function claudeEntry(template, spec, command, extra) {
  const entry = { ...template };
  if (spec.matcher) entry.matcher = spec.matcher;
  else delete entry.matcher;
  const handler = { type: "command", command };
  if (spec.timeout) handler.timeout = spec.timeout;
  entry.hooks = [handler, ...extra];
  return entry;
}

function mergeClaudeEvent(list, spec, command) {
  const out = [];
  let placed = false;
  for (const entry of list) {
    if (!isPlainObject(entry) || !Array.isArray(entry.hooks)) {
      out.push(entry);
      continue;
    }
    const ours = entry.hooks.filter((handler) => isRatchetClaudeHook(handler?.command));
    const theirs = entry.hooks.filter((handler) => !isRatchetClaudeHook(handler?.command));
    if (ours.length && !placed) {
      out.push(claudeEntry(entry, spec, command, theirs));
      placed = true;
      continue;
    }
    if (theirs.length) out.push({ ...entry, hooks: theirs });
  }
  if (!placed) out.push(claudeEntry({}, spec, command, []));
  return out;
}

/** Exactly one Ratchet handler per lifecycle event; unrelated handlers survive. */
export function mergeClaudeHooks(settings, command) {
  const out = isPlainObject(settings) ? structuredClone(settings) : {};
  if (out.hooks === undefined || out.hooks === null) out.hooks = {};
  else if (!isPlainObject(out.hooks)) throw new Error("hooks is not an object");
  for (const spec of CLAUDE_HOOK_EVENTS) {
    const current = out.hooks[spec.event];
    if (current !== undefined && current !== null && !Array.isArray(current)) {
      throw new Error(`hooks.${spec.event} is not an array`);
    }
    out.hooks[spec.event] = mergeClaudeEvent(Array.isArray(current) ? current : [], spec, command);
  }
  return out;
}

/** Quote a command argument only when the platform shell needs it. */
function commandArg(value) {
  const text = String(value);
  if (!/[\s"'&|<>]/.test(text)) return text;
  if (isWindows()) return `"${text.replaceAll('"', '""')}"`;
  return `'${text.replaceAll("'", "'\\''")}'`;
}

function ratchetCommand(ctx) {
  return `${commandArg(process.execPath)} ${commandArg(path.join(ctx.repoRoot, "adapters", "claude", "hook.mjs"))}`;
}

function claudeConfigDir(ctx) {
  return process.env.CLAUDE_CONFIG_DIR || path.join(ctx.home, ".claude");
}

function installClaude(ctx) {
  const file = projectOrUser(ctx, path.join(claudeConfigDir(ctx), "settings.json"), ".claude/settings.json");
  const raw = readText(file, "");
  let parsed = {};
  if (raw.trim()) {
    try {
      parsed = JSON.parse(raw);
    } catch {
      throw new Error(`${file} is not valid JSON. Fix it or move it before installing.`);
    }
  }
  const command = ratchetCommand(ctx);
  const settings = mergeClaudeHooks(parsed, command);
  const changed = JSON.stringify(settings) !== JSON.stringify(parsed);
  if (!changed) {
    ctx.actions.push(`unchanged ${file}`);
  } else {
    ctx.actions.push(`${raw.trim() ? "update" : "create"} ${file}`);
    if (!ctx.dryRun) {
      ensureDirFor(file);
      if (raw.trim()) {
        const backup = `${file}.ratchet.bak.${Date.now()}`;
        writeText(backup, raw);
        ctx.actions.push(`backup ${backup}`);
      }
      writeJson(file, settings);
    }
  }
  const skill = projectOrUser(ctx, path.join(claudeConfigDir(ctx), "skills/ratchet-mode"), ".claude/skills/ratchet-mode");
  ensureSkillLink(path.join(ctx.repoRoot, "skills", "ratchet-mode"), skill, ctx);
  const browserSkill = projectOrUser(ctx, path.join(claudeConfigDir(ctx), "skills/browser-lease"), ".claude/skills/browser-lease");
  ensureSkillLink(path.join(ctx.repoRoot, "skills", "browser-lease"), browserSkill, ctx);
  return [file, skill, browserSkill];
}

function opencodeAdapterFile(ctx) {
  const result = spawnSync("opencode", ["--version"], {
    encoding: "utf8",
    shell: isWindows(),
  });
  const text = `${result.stdout || ""}${result.stderr || ""}`.trim();
  const major = Number(text.match(/(\d+)\./)?.[1] ?? 2);
  return path.join(ctx.repoRoot, "adapters", "opencode", major >= 2 ? "ratchet.js" : "ratchet-v1.js");
}

function installOpencode(ctx, displayName = "OpenCode") {
  const adapter = opencodeAdapterFile(ctx);
  const dest = projectOrUser(
    ctx,
    path.join(opencodeConfigDir(ctx.home), "plugins", "ratchet.js"),
    ".opencode/plugins/ratchet.js",
  );
  ensureOwnedFile(dest, readText(adapter, ""), ctx);
  const skill = projectOrUser(ctx, path.join(ctx.home, ".agents/skills/ratchet-mode"), ".agents/skills/ratchet-mode");
  ensureSkillLink(path.join(ctx.repoRoot, "skills", "ratchet-mode"), skill, ctx);
  const browserSkill = projectOrUser(ctx, path.join(ctx.home, ".agents/skills/browser-lease"), ".agents/skills/browser-lease");
  ensureSkillLink(path.join(ctx.repoRoot, "skills", "browser-lease"), browserSkill, ctx);
  ctx.warnings.push(`${displayName}: restart the app after installing the plugin.`);
  return [dest, skill, browserSkill];
}

function codexHome(ctx) {
  return process.env.CODEX_HOME || path.join(ctx.home, ".codex");
}

function codexEntry(spec, command) {
  const entry = {};
  if (spec.matcher) entry.matcher = spec.matcher;
  entry.hooks = [
    {
      type: "command",
      command,
      timeout: spec.timeout,
      statusMessage: spec.statusMessage,
    },
  ];
  return entry;
}

function mergeCodexEvent(list, spec, command) {
  const out = [];
  let placed = false;
  for (const entry of list) {
    if (!isPlainObject(entry) || !Array.isArray(entry.hooks)) {
      out.push(entry);
      continue;
    }
    const ours = entry.hooks.filter((handler) => isRatchetHookCommand(handler?.command));
    const theirs = entry.hooks.filter((handler) => !isRatchetHookCommand(handler?.command));
    if (ours.length && !placed) {
      out.push(codexEntry(spec, command));
      placed = true;
    }
    if (theirs.length) out.push(theirs.length === entry.hooks.length ? entry : { ...entry, hooks: theirs });
  }
  if (!placed) out.push(codexEntry(spec, command));
  return out;
}

/** Exactly one Ratchet handler per lifecycle event; unrelated groups survive. */
export function mergeCodexHooks(hooks, command) {
  const out = isPlainObject(hooks) ? structuredClone(hooks) : {};
  for (const spec of CODEX_HOOK_EVENTS) {
    const current = out[spec.event];
    if (current !== undefined && current !== null && !Array.isArray(current)) {
      throw new Error(`hooks.${spec.event} is not an array`);
    }
    out[spec.event] = mergeCodexEvent(Array.isArray(current) ? current : [], spec, command);
  }
  return out;
}

export function removeCodexHooks(hooks) {
  let changed = false;
  for (const spec of CODEX_HOOK_EVENTS) {
    const list = hooks?.[spec.event];
    if (!Array.isArray(list)) continue;
    const next = [];
    let removed = false;
    for (const entry of list) {
      if (!isPlainObject(entry) || !Array.isArray(entry.hooks)) {
        next.push(entry);
        continue;
      }
      const kept = entry.hooks.filter((handler) => !isRatchetHookCommand(handler?.command));
      if (kept.length === entry.hooks.length) {
        next.push(entry);
        continue;
      }
      removed = true;
      if (kept.length) next.push({ ...entry, hooks: kept });
    }
    if (!removed) continue;
    hooks[spec.event] = next;
    changed = true;
  }
  return changed;
}

function installCodex(ctx) {
  const file = projectOrUser(ctx, path.join(codexHome(ctx), "hooks.json"), ".codex/hooks.json");
  const raw = readText(file, "");
  let parsed = { hooks: {} };
  if (raw.trim()) {
    try {
      parsed = JSON.parse(raw);
    } catch {
      throw new Error(`${file} is not valid JSON. Fix it or move it before installing.`);
    }
  }
  const command = `${commandArg(process.execPath)} ${commandArg(path.join(ctx.repoRoot, "adapters", "codex", "hook.mjs"))}`;
  const settings = { ...parsed, hooks: mergeCodexHooks(parsed.hooks ?? {}, command) };
  const changed = JSON.stringify(settings) !== JSON.stringify(parsed);

  if (!changed) {
    ctx.actions.push(`unchanged ${file}`);
  } else {
    ctx.actions.push(`${raw.trim() ? "update" : "create"} ${file}`);
    if (!ctx.dryRun) {
      ensureDirFor(file);
      if (raw.trim()) {
        const backup = `${file}.ratchet.bak.${Date.now()}`;
        writeText(backup, raw);
        ctx.actions.push(`backup ${backup}`);
      }
      writeJson(file, settings);
    }
  }

  const skill = projectOrUser(ctx, path.join(ctx.home, ".agents/skills/ratchet-mode"), ".agents/skills/ratchet-mode");
  ensureSkillLink(path.join(ctx.repoRoot, "skills", "ratchet-mode"), skill, ctx);
  const browserSkill = projectOrUser(ctx, path.join(ctx.home, ".agents/skills/browser-lease"), ".agents/skills/browser-lease");
  ensureSkillLink(path.join(ctx.repoRoot, "skills", "browser-lease"), browserSkill, ctx);

  if (!ctx.dryRun) {
    try {
      // Project hooks still take their trust state from the user's Codex home.
      const trust = installTrust(codexHome(ctx), file);
      if (trust.ok) ctx.actions.push(`trust ${trust.entries.length} codex hooks`);
      else ctx.warnings.push(`Codex trust: ${trust.reason}`);
    } catch (error) {
      ctx.warnings.push(`Codex trust failed: ${error.message}`);
    }
    const version = spawnSync("codex", ["--version"], { encoding: "utf8", shell: isWindows() });
    const text = `${version.stdout || ""}${version.stderr || ""}`.trim();
    const match = text.match(/(\d+)\.(\d+)\.(\d+)/);
    if (match && !(match[1] === "0" && match[2] === "163")) {
      ctx.warnings.push(`Codex ${text} is not the version the trust hash was verified against (0.163); run /hooks if the hook is skipped`);
    }
  }

  ctx.warnings.push(
    "Codex: trust is written automatically for all four lifecycle hooks (hash verified on 0.163 for PreToolUse). If a Codex upgrade changes the trust format, run /hooks in the TUI. The hook is a no-op outside a repo with .ratchet/config.json or .ratchet/current.",
  );
  return [file, skill, browserSkill];
}

function escapeRegExp(text) {
  return String(text).replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function updateDshPatch(file, pluginPath, ctx) {
  const block = dshPatchBlock(pluginPath);
  const raw = exists(file) ? readText(file, "") : "";
  let next;
  if (raw.includes(DSH_PATCH_START) && raw.includes(DSH_PATCH_END)) {
    const pattern = new RegExp(`${escapeRegExp(DSH_PATCH_START)}[\\s\\S]*?${escapeRegExp(DSH_PATCH_END)}`);
    next = raw.replace(pattern, block);
  } else if (!raw.trim()) {
    next = `${block}\n`;
  } else {
    const stripped = raw.replace(/^\s*\[\]\s*$/m, "").trimEnd();
    next = stripped ? `${stripped}\n${block}\n` : `${block}\n`;
  }
  if (next === raw) {
    ctx.actions.push(`unchanged ${file}`);
    return;
  }
  ctx.actions.push(`${raw.trim() ? "update" : "create"} ${file}`);
  if (!ctx.dryRun) {
    ensureDirFor(file);
    if (raw.trim()) {
      const backup = `${file}.ratchet.bak.${Date.now()}`;
      writeText(backup, raw);
      ctx.actions.push(`backup ${backup}`);
    }
    writeText(file, next);
  }
}

function installDsh(ctx) {
  const paths = dshPaths(ctx.home);
  const adapter = path.join(ctx.repoRoot, "adapters", "dsh", "ratchet.mjs");
  ensureOwnedFile(paths.plugin, readText(adapter, ""), ctx);
  updateDshPatch(paths.patch, paths.plugin, ctx);
  const skill = path.join(ctx.home, ".agents/skills/ratchet-mode");
  ensureSkillLink(path.join(ctx.repoRoot, "skills", "ratchet-mode"), skill, ctx);
  const browserSkill = path.join(ctx.home, ".agents/skills/browser-lease");
  ensureSkillLink(path.join(ctx.repoRoot, "skills", "browser-lease"), browserSkill, ctx);
  ctx.warnings.push("DeepSeek Harness: start a new DSH session (or restart T3 Code) after installing the plugin.");
  return [paths.plugin, paths.patch, skill, browserSkill];
}

function removeDshPatch(ctx, protect) {
  const paths = dshPaths(ctx.home);
  if (protect.has(paths.patch)) {
    ctx.actions.push(`keep ${paths.patch} (shared with another harness)`);
    return;
  }
  if (!exists(paths.patch)) return;
  const raw = readText(paths.patch, "");
  if (!raw.includes(DSH_PATCH_START)) return;
  const pattern = new RegExp(`\\n?${escapeRegExp(DSH_PATCH_START)}[\\s\\S]*?${escapeRegExp(DSH_PATCH_END)}\\n?`, "g");
  const next = raw.replace(pattern, "\n").replace(/\n{3,}/g, "\n\n").trim();
  ctx.actions.push(next ? `update ${paths.patch} (remove ratchet dsh adapter)` : `remove ${paths.patch}`);
  if (!ctx.dryRun) {
    if (raw.trim()) writeText(`${paths.patch}.ratchet.bak.${Date.now()}`, raw);
    if (next) writeText(paths.patch, `${next}\n`);
    else fs.rmSync(paths.patch, { force: true });
  }
}

export function installHarness(name, ctx) {
  switch (name) {
    case "pi":
      return installPi(ctx);
    case "claude":
      return installClaude(ctx);
    case "opencode":
      return installOpencode(ctx);
    case "t3":
      return installOpencode(ctx, "T3 Code");
    case "codex":
      return installCodex(ctx);
    case "dsh":
      return installDsh(ctx);
    default:
      throw new Error(`unknown harness: ${name}`);
  }
}

function removeIfOurs(file, marker, ctx) {
  if (!exists(file)) return;
  if (isSymlink(file)) return;
  const text = readText(file, "");
  if (!text.includes(marker)) {
    ctx.actions.push(`left ${file} (not ours)`);
    return;
  }
  ctx.actions.push(`remove ${file}`);
  if (!ctx.dryRun) fs.rmSync(file, { force: true });
}

function removeClaudeHooks(parsed) {
  let changed = false;
  for (const spec of CLAUDE_HOOK_EVENTS) {
    const list = parsed?.hooks?.[spec.event];
    if (!Array.isArray(list)) continue;
    const next = [];
    let removed = false;
    for (const entry of list) {
      if (!isPlainObject(entry) || !Array.isArray(entry.hooks)) {
        next.push(entry);
        continue;
      }
      const hooks = entry.hooks.filter((handler) => !isRatchetClaudeHook(handler?.command));
      if (hooks.length === entry.hooks.length) {
        next.push(entry);
        continue;
      }
      removed = true;
      if (hooks.length) next.push({ ...entry, hooks });
    }
    if (!removed) continue;
    parsed.hooks[spec.event] = next;
    changed = true;
  }
  return changed;
}

function removeClaudeHook(ctx) {
  const file = projectOrUser(ctx, path.join(claudeConfigDir(ctx), "settings.json"), ".claude/settings.json");
  if (!exists(file)) return;
  const raw = readText(file, "");
  let parsed;
  try {
    parsed = JSON.parse(raw);
  } catch {
    ctx.warnings.push(`${file} is not valid JSON; leaving it alone`);
    return;
  }
  if (!removeClaudeHooks(parsed)) return;
  ctx.actions.push(`update ${file} (remove ratchet hooks)`);
  if (!ctx.dryRun) {
    writeText(`${file}.ratchet.bak.${Date.now()}`, raw);
    writeJson(file, parsed);
  }
}

function removeCodexHook(ctx) {
  const file = projectOrUser(ctx, path.join(codexHome(ctx), "hooks.json"), ".codex/hooks.json");
  if (!exists(file)) return;
  const raw = readText(file, "");
  let parsed;
  try {
    parsed = JSON.parse(raw);
  } catch {
    ctx.warnings.push(`${file} is not valid JSON; leaving it alone`);
    return;
  }
  if (!parsed?.hooks || !removeCodexHooks(parsed.hooks)) return;
  ctx.actions.push(`update ${file} (remove ratchet hooks)`);
  if (!ctx.dryRun) {
    writeText(`${file}.ratchet.bak.${Date.now()}`, raw);
    writeJson(file, parsed);
  }
}

export function uninstallHarness(name, ctx, record, protect = new Set()) {
  for (const p of record?.paths ?? []) {
    if (protect.has(p)) {
      ctx.actions.push(`keep ${p} (shared with another harness)`);
      continue;
    }
    if ((p.endsWith("ratchet-mode") || p.endsWith("browser-lease")) && isSymlink(p)) {
      ctx.actions.push(`unlink ${p}`);
      if (!ctx.dryRun) fs.rmSync(p, { force: true });
    } else if (p.endsWith("ratchet.js") || p.endsWith("ratchet.ts") || p.endsWith("ratchet.mjs")) {
      removeIfOurs(p, "ratchet", ctx);
    }
  }
  if (name === "claude") removeClaudeHook(ctx);
  if (name === "codex") removeCodexHook(ctx);
  if (name === "dsh") removeDshPatch(ctx, protect);
}

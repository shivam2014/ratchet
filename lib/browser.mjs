import crypto from "node:crypto";
import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { execFileSync, spawn } from "node:child_process";

const BIN = path.join(import.meta.dirname, "..", "bin", "ratchet.mjs");
const TTL_MS = Number(process.env.RATCHET_BROWSER_TTL_MS ?? 30 * 60 * 1000);
const GRACE_MS = Number(process.env.RATCHET_BROWSER_GRACE_MS ?? 90 * 1000);
const HARD_MS = Number(process.env.RATCHET_BROWSER_HARD_MS ?? 4 * 60 * 60 * 1000);
const RECONCILE_MS = Number(process.env.RATCHET_BROWSER_RECONCILE_MS ?? 30 * 1000);
const CHROME_PATHS = [
  process.env.CHROME,
  "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
  "/Applications/Chromium.app/Contents/MacOS/Chromium",
  "/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge",
  "/usr/bin/google-chrome",
  "/usr/bin/chromium",
  "/usr/bin/chromium-browser",
];

export function defaultHome() {
  return process.env.RATCHET_BROWSER_HOME || process.env.HOME || process.env.USERPROFILE || os.homedir();
}

export function browserHome(home = defaultHome()) {
  return path.join(home, ".ratchet", "browser");
}

export function socketPath(home = defaultHome()) {
  if (process.platform === "win32") {
    const digest = crypto.createHash("sha1").update(path.resolve(home)).digest("hex").slice(0, 12);
    return `\\\\.\\pipe\\ratchet-browser-${digest}`;
  }
  return path.join(browserHome(home), "browser.sock");
}

export function pidPath(home = defaultHome()) {
  return path.join(browserHome(home), "browser.pid");
}

function profilesRoot(home) {
  return path.join(browserHome(home), "profiles");
}

function leasesPath(home) {
  return path.join(browserHome(home), "leases.json");
}

function protectedPath(home) {
  return path.join(browserHome(home), "protected.json");
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function readPid(file) {
  try {
    const pid = Number(fs.readFileSync(file, "utf8").trim());
    return Number.isInteger(pid) && pid > 0 ? pid : 0;
  } catch {
    return 0;
  }
}

function processStart(pid) {
  if (!pid || process.platform === "win32") return "";
  try {
    return execFileSync("/bin/ps", ["-o", "lstart=", "-p", String(pid)], { encoding: "utf8" }).trim();
  } catch {
    return "";
  }
}

function processAlive(pid, start = "") {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
  } catch {
    return false;
  }
  if (!start) return true;
  const current = processStart(pid);
  return !current || current === start;
}

async function waitGone(pid, ms) {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    if (!processAlive(pid)) return true;
    await sleep(50);
  }
  return !processAlive(pid);
}

async function killTree(pid) {
  if (!pid) return;
  try {
    process.kill(-pid, "SIGTERM");
  } catch {
    try { process.kill(pid, "SIGTERM"); } catch { /* already gone */ }
  }
  if (await waitGone(pid, 2000)) return;
  try {
    process.kill(-pid, "SIGKILL");
  } catch {
    try { process.kill(pid, "SIGKILL"); } catch { /* already gone */ }
  }
  await waitGone(pid, 2000);
}

function protectedPrefixes(home) {
  try {
    const list = JSON.parse(fs.readFileSync(protectedPath(home), "utf8"));
    if (!Array.isArray(list)) return [];
    return list
      .filter((value) => typeof value === "string" && value)
      .map((value) => (value.startsWith("~/") ? path.join(home, value.slice(2)) : value));
  } catch {
    return [];
  }
}

function isProtected(profile, home) {
  const target = path.resolve(profile);
  return protectedPrefixes(home).some((prefix) => {
    const protectedRoot = path.resolve(prefix);
    return target === protectedRoot || target.startsWith(protectedRoot + path.sep);
  });
}

function profileDeletable(profile, home) {
  const root = path.resolve(profilesRoot(home));
  const target = path.resolve(profile);
  if (target === root || !target.startsWith(root + path.sep)) return false;
  return !isProtected(profile, home);
}

async function deleteProfile(profile, home) {
  if (!profileDeletable(profile, home)) return false;
  try {
    fs.rmSync(profile, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    return true;
  } catch {
    return false;
  }
}

export function chromePath() {
  for (const candidate of CHROME_PATHS) {
    if (candidate && fs.existsSync(candidate)) return candidate;
  }
  throw new Error("no Chrome or Chromium found; set CHROME to the binary");
}

async function launchChrome(profile) {
  fs.mkdirSync(profile, { recursive: true });
  const logFile = path.join(profile, "chrome.log");
  const flags = [
    "--headless=new", "--disable-gpu", "--hide-scrollbars", "--mute-audio",
    "--no-first-run", "--no-default-browser-check", "--use-mock-keychain",
    // CI containers have a small /dev/shm and often cannot use Chrome's
    // namespace sandbox. Keep the sandbox locally; drop it only in CI.
    "--disable-dev-shm-usage",
    ...(process.env.CI ? ["--no-sandbox"] : []),
    "--remote-debugging-port=0", `--user-data-dir=${profile}`, "about:blank",
  ];
  const logFd = fs.openSync(logFile, "a");
  const child = spawn(chromePath(), flags, {
    detached: true,
    stdio: ["ignore", "ignore", logFd],
  });
  fs.closeSync(logFd);

  const portFile = path.join(profile, "DevToolsActivePort");
  // Cold-starting Chrome on a busy CI runner can take longer than ten seconds.
  const end = Date.now() + 20000;
  while (Date.now() < end) {
    if (fs.existsSync(portFile)) {
      const port = Number(fs.readFileSync(portFile, "utf8").trim().split("\n")[0]);
      if (port) return { pid: child.pid, port, cdpUrl: `http://127.0.0.1:${port}` };
    }
    if (child.exitCode !== null || child.signalCode !== null) break;
    await sleep(50);
  }
  await killTree(child.pid);
  const tail = fs.existsSync(logFile)
    ? fs.readFileSync(logFile, "utf8").trim().split("\n").slice(-4).join(" ")
    : "";
  throw new Error(`Chrome did not open a debugging port${tail ? `: ${tail}` : ""}`);
}

function loadLeases(home) {
  try {
    const parsed = JSON.parse(fs.readFileSync(leasesPath(home), "utf8"));
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return new Map();
    return new Map(Object.entries(parsed));
  } catch {
    return new Map();
  }
}

function saveLeases(home, leases) {
  const file = leasesPath(home);
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  const tmp = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, `${JSON.stringify(Object.fromEntries(leases), null, 2)}\n`, { mode: 0o600 });
  fs.renameSync(tmp, file);
}

async function reapLease(lease, home, reason) {
  if (processAlive(lease.chromePid, lease.chromeStart)) await killTree(lease.chromePid);
  const deleted = await deleteProfile(lease.profile, home);
  return {
    id: lease.id,
    reason,
    chromePid: lease.chromePid,
    profile: lease.profile,
    profileDeleted: deleted,
  };
}

async function reconcile(leases, home, options = {}) {
  const dryRun = Boolean(options.dryRun);
  const now = Date.now();
  const reaped = [];

  for (const [id, lease] of [...leases]) {
    if (!processAlive(lease.chromePid, lease.chromeStart)) {
      if (!dryRun) {
        leases.delete(id);
        await deleteProfile(lease.profile, home);
      }
      reaped.push({ id, reason: "chrome-gone" });
      continue;
    }

    const ownerAlive = processAlive(lease.ownerPid, lease.ownerStart);
    let reason = null;
    if (!ownerAlive) {
      lease.ownerGoneAt ??= now;
      if (now - lease.ownerGoneAt >= GRACE_MS) reason = "owner-gone";
    } else if (now >= lease.expiresAt) {
      lease.expiredAt ??= now;
      if (now - lease.expiredAt >= GRACE_MS) reason = "expired";
    }

    if (!reason) continue;
    if (dryRun) {
      reaped.push({ id, reason });
      continue;
    }
    reaped.push(await reapLease(lease, home, reason));
    leases.delete(id);
  }

  if (!dryRun) saveLeases(home, leases);
  return reaped;
}

function automationProfile(profile, home) {
  if (isProtected(profile, home)) return false;
  const target = path.resolve(profile);
  const roots = [
    path.resolve(os.tmpdir()),
    "/var/folders",
    "/tmp",
    path.join(home, "Library", "Caches", "ms-playwright"),
    path.join(home, ".cache", "ms-playwright"),
  ];
  return roots.some((root) => target === root || target.startsWith(path.resolve(root) + path.sep));
}

function headlessBrowserRows() {
  if (process.platform === "win32") return [];
  let output;
  try {
    output = execFileSync("/bin/ps", ["-Awwo", "pid=,ppid=,lstart=,command="], { encoding: "utf8" });
  } catch {
    return [];
  }
  const rows = [];
  for (const line of output.split("\n")) {
    const match = line.match(/^\s*(\d+)\s+(\d+)\s+(\w{3}\s+\w{3}\s+\d+\s+\d{2}:\d{2}:\d{2}\s+\d{4})\s+(.*)$/);
    if (!match) continue;
    const [, pid, ppid, start, command] = match;
    if (!command.includes("--headless")) continue;
    if (!/(\/Google Chrome |\/Chromium |chrome-headless-shell|\/Microsoft Edge )/.test(command)) continue;
    const profile = command.match(/--user-data-dir=(\S+)/)?.[1];
    if (!profile) continue;
    rows.push({
      pid: Number(pid),
      ppid: Number(ppid),
      profile,
      ageMs: Math.max(0, Date.now() - (Date.parse(start) || Date.now())),
    });
  }
  return rows;
}

export function audit(home = defaultHome(), options = {}) {
  const leases = loadLeases(home);
  const active = [];
  const stale = [];
  const leasePids = new Set();

  for (const lease of leases.values()) {
    leasePids.add(lease.chromePid);
    const entry = {
      id: lease.id,
      ownerPid: lease.ownerPid,
      profile: lease.profile,
      cdpUrl: lease.cdpUrl,
    };
    if (processAlive(lease.chromePid, lease.chromeStart)
      && processAlive(lease.ownerPid, lease.ownerStart)
      && Date.now() < lease.expiresAt) {
      active.push(entry);
    } else {
      stale.push(entry);
    }
  }

  const minAge = options.minAgeMs ?? Number(process.env.RATCHET_BROWSER_AUDIT_AGE_MS ?? 30000);
  const unmanaged = headlessBrowserRows()
    .filter((row) => !leasePids.has(row.pid) && row.ageMs >= minAge && automationProfile(row.profile, home))
    .map((row) => ({ pid: row.pid, ppid: row.ppid, profile: row.profile, ageMs: row.ageMs }));

  return { active, stale, unmanaged };
}

function cleanupStale(socket, pidFile) {
  const pid = readPid(pidFile);
  if (pid && processAlive(pid)) return false;
  try { fs.rmSync(socket, { force: true }); } catch { /* already gone */ }
  try { fs.rmSync(pidFile, { force: true }); } catch { /* already gone */ }
  return true;
}

function roundTrip(socket, message, timeoutMs = 1500) {
  return new Promise((resolve) => {
    let client;
    try {
      client = net.createConnection(socket);
    } catch (error) {
      resolve({ ok: false, reason: error.code ?? "connect-error" });
      return;
    }
    let buffer = "";
    let settled = false;
    const finish = (value) => {
      if (settled) return;
      settled = true;
      client.destroy();
      resolve(value);
    };
    client.setTimeout(timeoutMs);
    client.once("connect", () => {
      client.write(`${JSON.stringify(message)}\n`);
    });
    client.on("data", (chunk) => {
      buffer += chunk.toString();
      const newline = buffer.indexOf("\n");
      if (newline === -1) return;
      try {
        finish(JSON.parse(buffer.slice(0, newline)));
      } catch {
        finish({ ok: false, reason: "bad-json" });
      }
    });
    client.once("error", (error) => finish({ ok: false, reason: error.code ?? "error" }));
    client.once("timeout", () => finish({ ok: false, reason: "timeout" }));
    client.once("close", () => finish({ ok: false, reason: "closed" }));
  });
}

export function probe(socket, options = {}) {
  return roundTrip(socket, { op: "ping" }, options.timeoutMs);
}

export function request(socket, message, options = {}) {
  return roundTrip(socket, message, options.timeoutMs ?? 30000);
}

async function waitForProbe(socket, ms) {
  const end = Date.now() + ms;
  let last = { ok: false, reason: "timeout" };
  while (Date.now() < end) {
    last = await probe(socket);
    if (last.ok) return last;
    await sleep(50);
  }
  return last;
}

export async function ensure(home = defaultHome(), options = {}) {
  const socket = socketPath(home);
  const existing = await probe(socket);
  if (existing.ok) return { ok: true, started: false, socket, ...existing };

  fs.mkdirSync(browserHome(home), { recursive: true, mode: 0o700 });
  const lock = path.join(browserHome(home), "start.lock");
  let locked = false;
  try {
    fs.mkdirSync(lock);
    locked = true;
  } catch (error) {
    if (error.code !== "EEXIST") throw error;
    try {
      if (Date.now() - fs.statSync(lock).mtimeMs > 30000) {
        fs.rmdirSync(lock);
        fs.mkdirSync(lock);
        locked = true;
      }
    } catch {
      // Another caller owns or just released the lock.
    }
  }

  if (!locked) {
    const ready = await waitForProbe(socket, options.waitMs ?? 3000);
    return ready.ok
      ? { ok: true, started: false, socket, ...ready }
      : { ok: false, started: false, socket, reason: "start-in-progress" };
  }

  try {
    const again = await probe(socket);
    if (again.ok) return { ok: true, started: false, socket, ...again };
    if (!cleanupStale(socket, pidPath(home))) {
      return { ok: false, started: false, socket, reason: "alive-but-unresponsive" };
    }

    const child = spawn(process.execPath, [BIN, "browser", "serve"], {
      detached: true,
      stdio: "ignore",
      env: { ...process.env, RATCHET_BROWSER_HOME: home },
    });
    child.unref();

    const ready = await waitForProbe(socket, options.waitMs ?? 3000);
    if (ready.ok) return { ok: true, started: true, socket, pid: child.pid, ...ready };
    try { process.kill(child.pid, "SIGTERM"); } catch { /* already gone */ }
    return { ok: false, started: true, socket, pid: child.pid, reason: ready.reason ?? "start-timeout" };
  } finally {
    try { fs.rmdirSync(lock); } catch { /* already released */ }
  }
}

async function handleMessage(home, leases, message, shutdown) {
  if (message.op === "ping") return { ok: true, pid: process.pid };
  if (message.op === "status") {
    return { ok: true, pid: process.pid, leases: [...leases.values()] };
  }
  if (message.op === "lease") {
    const ownerPid = Number(message.ownerPid);
    if (!Number.isInteger(ownerPid) || ownerPid <= 0) {
      return { ok: false, reason: "owner-pid-required" };
    }
    const root = profilesRoot(home);
    fs.mkdirSync(root, { recursive: true, mode: 0o700 });
    const profile = fs.mkdtempSync(path.join(root, "lease-"));
    let chrome;
    try {
      chrome = await launchChrome(profile);
    } catch (error) {
      await deleteProfile(profile, home);
      return { ok: false, reason: error.message };
    }
    const now = Date.now();
    const ttl = Number(message.ttlMs) > 0 ? Number(message.ttlMs) : TTL_MS;
    const lease = {
      id: crypto.randomUUID(),
      ownerPid,
      ownerStart: processStart(ownerPid),
      purpose: String(message.purpose ?? ""),
      chromePid: chrome.pid,
      chromeStart: processStart(chrome.pid),
      profile,
      cdpUrl: chrome.cdpUrl,
      createdAt: now,
      heartbeatAt: now,
      expiresAt: now + ttl,
      hardCapAt: now + HARD_MS,
      status: "active",
    };
    leases.set(lease.id, lease);
    saveLeases(home, leases);
    return { ok: true, lease };
  }
  if (message.op === "release") {
    const lease = leases.get(message.id);
    if (!lease) return { ok: false, reason: "unknown-lease" };
    const reaped = await reapLease(lease, home, "released");
    leases.delete(lease.id);
    saveLeases(home, leases);
    return { ok: true, reaped };
  }
  if (message.op === "heartbeat") {
    const lease = leases.get(message.id);
    if (!lease) return { ok: false, reason: "unknown-lease" };
    const now = Date.now();
    lease.heartbeatAt = now;
    lease.expiresAt = Math.min(now + TTL_MS, lease.hardCapAt);
    delete lease.expiredAt;
    delete lease.ownerGoneAt;
    saveLeases(home, leases);
    return { ok: true, expiresAt: lease.expiresAt };
  }
  if (message.op === "reap") {
    const reaped = await reconcile(leases, home, { dryRun: Boolean(message.dryRun) });
    return { ok: true, reaped };
  }
  if (message.op === "shutdown") {
    setTimeout(() => { void shutdown(); }, 10);
    return { ok: true };
  }
  return { ok: false, reason: "unknown-op" };
}

export async function startServer(home = defaultHome()) {
  const dir = browserHome(home);
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const socket = socketPath(home);
  const pidFile = pidPath(home);

  const existing = await probe(socket);
  if (existing.ok) {
    process.stderr.write(`browser: already running pid=${existing.pid}\n`);
    return;
  }
  if (!cleanupStale(socket, pidFile)) {
    throw new Error("browser supervisor is alive but not answering");
  }

  const leases = loadLeases(home);
  await reconcile(leases, home);

  let closing = false;
  const shutdown = async () => {
    if (closing) return;
    closing = true;
    for (const lease of [...leases.values()]) {
      await reapLease(lease, home, "shutdown");
      leases.delete(lease.id);
    }
    saveLeases(home, leases);
    server.close();
  };

  const server = net.createServer((client) => {
    let buffer = "";
    client.on("data", (chunk) => {
      buffer += chunk.toString();
      let newline;
      while ((newline = buffer.indexOf("\n")) !== -1) {
        const line = buffer.slice(0, newline);
        buffer = buffer.slice(newline + 1);
        let message;
        try {
          message = JSON.parse(line);
        } catch {
          client.write(`${JSON.stringify({ ok: false, reason: "bad-json" })}\n`);
          continue;
        }
        handleMessage(home, leases, message, shutdown)
          .then((result) => client.write(`${JSON.stringify(result)}\n`))
          .catch((error) => client.write(`${JSON.stringify({ ok: false, reason: error.message })}\n`));
      }
    });
  });

  await new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(socket, () => {
      server.removeListener("error", reject);
      resolve();
    });
  });
  try { fs.chmodSync(socket, 0o600); } catch { /* Windows named pipe */ }
  fs.writeFileSync(pidFile, `${process.pid}\n`, { mode: 0o600 });

  const removeFiles = () => {
    try { fs.rmSync(socket, { force: true }); } catch { /* already gone */ }
    try { fs.rmSync(pidFile, { force: true }); } catch { /* already gone */ }
  };
  process.once("SIGTERM", () => { void shutdown().then(removeFiles).finally(() => process.exit(0)); });
  process.once("SIGINT", () => { void shutdown().then(removeFiles).finally(() => process.exit(0)); });
  server.once("close", removeFiles);

  const timer = setInterval(() => {
    reconcile(leases, home).catch(() => { /* keep the supervisor alive */ });
  }, RECONCILE_MS);
  timer.unref?.();

  await new Promise(() => {});
}

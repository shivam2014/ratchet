import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFileSync, spawn, spawnSync } from "node:child_process";
import { browserHome, chromePath, socketPath } from "../lib/browser.mjs";
import { buildProfile } from "../lib/sandbox.mjs";

const WINDOWS = process.platform === "win32";

const BIN = path.join(import.meta.dirname, "..", "bin", "ratchet.mjs");
const ROOT = path.join(import.meta.dirname, "..");

function temp(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ratchet-browser-"));
  t.after(() => {
    stop(dir);
    fs.rmSync(dir, { recursive: true, force: true });
  });
  return dir;
}

function env(home) {
  return {
    ...process.env,
    HOME: home,
    USERPROFILE: home,
    RATCHET_BROWSER_HOME: home,
    RATCHET_BROWSER_TTL_MS: "60000",
    RATCHET_BROWSER_GRACE_MS: "200",
    RATCHET_BROWSER_RECONCILE_MS: "100",
    NO_COLOR: "1",
  };
}

function cli(home, args, extraEnv = {}) {
  return spawnSync(process.execPath, [BIN, "browser", ...args], {
    cwd: ROOT,
    env: { ...env(home), ...extraEnv },
    encoding: "utf8",
    timeout: 15000,
  });
}

function startAsync(home) {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, [BIN, "browser", "start"], {
      cwd: ROOT,
      env: env(home),
      stdio: ["ignore", "pipe", "pipe"],
    });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (chunk) => { stdout += chunk; });
    child.stderr.on("data", (chunk) => { stderr += chunk; });
    child.on("exit", (code) => resolve({ code, stdout, stderr }));
  });
}

function stop(home) {
  cli(home, ["stop"]);
  const pidFile = path.join(browserHome(home), "browser.pid");
  try {
    const pid = Number(fs.readFileSync(pidFile, "utf8").trim());
    if (pid > 0) process.kill(pid, "SIGKILL");
  } catch {
    // The supervisor is already gone.
  }
}

test("browser status reports absent without creating state", { timeout: 20000 }, (t) => {
  const home = temp(t);
  const result = cli(home, ["status"]);
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /browser: absent/);
  assert.equal(fs.existsSync(browserHome(home)), false);
});

test("browser start serves status and stop removes the socket", { timeout: 30000 }, async (t) => {
  const home = temp(t);
  const started = cli(home, ["start"]);
  assert.equal(started.status, 0, started.stderr);
  assert.match(started.stdout, /browser: ready/);
  assert.ok(fs.existsSync(socketPath(home)), "socket was not created");

  const status = cli(home, ["status"]);
  assert.equal(status.status, 0, status.stderr);
  assert.match(status.stdout, /browser: ready pid=\d+/);

  const stopped = cli(home, ["stop"]);
  assert.equal(stopped.status, 0, stopped.stderr);
  assert.match(stopped.stdout, /browser: stopped/);

  for (let attempt = 0; attempt < 60 && fs.existsSync(socketPath(home)); attempt += 1) {
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  assert.equal(fs.existsSync(socketPath(home)), false, "socket was not removed");
});

test("browser start replaces a stale socket and pid", { timeout: 30000, skip: WINDOWS }, (t) => {
  const home = temp(t);
  fs.mkdirSync(browserHome(home), { recursive: true });
  fs.writeFileSync(path.join(browserHome(home), "browser.pid"), "999999\n");
  fs.writeFileSync(socketPath(home), "stale");

  const result = cli(home, ["start"]);
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /browser: ready/);
  assert.ok(fs.existsSync(socketPath(home)));
});

test("two concurrent starts leave one supervisor", { timeout: 40000 }, async (t) => {
  const home = temp(t);
  const [first, second] = await Promise.all([startAsync(home), startAsync(home)]);
  assert.equal(first.code, 0, first.stderr);
  assert.equal(second.code, 0, second.stderr);

  const status = cli(home, ["status"]);
  assert.match(status.stdout, /browser: ready pid=\d+/);

  const pid = Number(fs.readFileSync(path.join(browserHome(home), "browser.pid"), "utf8").trim());
  assert.ok(pid > 0);

  const stopped = cli(home, ["stop"]);
  assert.match(stopped.stdout, /browser: stopped/);
  await new Promise((resolve) => setTimeout(resolve, 300));

  const after = cli(home, ["status"]);
  assert.match(after.stdout, /browser: absent/);
});

function hasChrome() {
  try {
    chromePath();
    return true;
  } catch {
    return false;
  }
}

function chromePids(profile) {
  const out = execFileSync("/bin/ps", ["-Awwo", "pid=,command="], { encoding: "utf8" });
  return out.split("\n")
    .filter((line) => line.includes("--headless") && line.includes(`--user-data-dir=${profile}`))
    .map((line) => Number(line.trim().split(/\s+/, 1)[0]))
    .filter((pid) => Number.isInteger(pid) && pid > 0);
}

async function waitFor(check, ms) {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    if (await check()) return true;
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  return false;
}

function statusJson(home) {
  return JSON.parse(cli(home, ["status", "--json"]).stdout);
}

test("browser acquire and release clean up Chrome and profile", { timeout: 60000, skip: WINDOWS || !hasChrome() }, async (t) => {
  const home = temp(t);
  const started = cli(home, ["start"]);
  assert.equal(started.status, 0, started.stderr);

  const acquired = cli(home, ["acquire", "--json"]);
  assert.equal(acquired.status, 0, acquired.stderr);
  const lease = JSON.parse(acquired.stdout);
  assert.match(lease.cdpUrl, /^http:\/\/127\.0\.0\.1:\d+/);
  assert.ok(fs.existsSync(lease.profile), "profile was not created");
  assert.ok(chromePids(lease.profile).length > 0, "Chrome was not started");

  const released = cli(home, ["release", lease.id]);
  assert.equal(released.status, 0, released.stderr);
  assert.ok(await waitFor(() => !fs.existsSync(lease.profile) && chromePids(lease.profile).length === 0, 5000),
    "lease was not cleaned up");
});

test("owner death reaps the lease and its Chrome", { timeout: 60000, skip: WINDOWS || !hasChrome() }, async (t) => {
  const home = temp(t);
  assert.equal(cli(home, ["start"]).status, 0);
  const owner = spawn("/bin/sleep", ["60"], { stdio: "ignore" });

  const acquired = cli(home, ["acquire", "--json", "--owner-pid", String(owner.pid)]);
  assert.equal(acquired.status, 0, acquired.stderr);
  const lease = JSON.parse(acquired.stdout);

  owner.kill("SIGKILL");
  assert.ok(await waitFor(() => {
    const status = statusJson(home);
    return status.ok && status.leases.length === 0;
  }, 10000), "owner-gone lease was not reaped");
  assert.ok(await waitFor(() => !fs.existsSync(lease.profile) && chromePids(lease.profile).length === 0, 5000),
    "Chrome or profile survived the reap");
});

test("browser run passes the address and releases on exit", { timeout: 60000, skip: WINDOWS || !hasChrome() }, async (t) => {
  const home = temp(t);
  const script = path.join(home, "child.mjs");
  fs.writeFileSync(script, [
    "console.log(process.env.BROWSER_CDP_URL || 'missing');",
    "console.log(process.env.BROWSER_PROFILE || 'missing');",
    "",
  ].join("\n"));

  const result = cli(home, ["run", "--", process.execPath, script]);
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /http:\/\/127\.0\.0\.1:\d+/);
  const [url, profile] = result.stdout.trim().split("\n");
  assert.match(url, /^http:\/\/127\.0\.0\.1:\d+$/);
  assert.notEqual(profile, "missing");
  assert.ok(await waitFor(() => !fs.existsSync(profile) && chromePids(profile).length === 0, 5000),
    "run left Chrome or the profile behind");
});

test("sandbox profile denies direct Chrome execution", { timeout: 30000 }, (t) => {
  const chrome = "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome";
  if (!fs.existsSync(chrome) || !fs.existsSync("/usr/bin/sandbox-exec")) {
    t.skip("Chrome or sandbox-exec is not installed");
    return;
  }
  const profile = buildProfile(ROOT, null, { home: ROOT });
  assert.match(profile, /deny process-exec \(subpath "\/Applications\/Google Chrome\.app"\)/);
  const result = spawnSync("/usr/bin/sandbox-exec", ["-p", profile, "/bin/sh", "-c", `"${chrome}" --version`], {
    encoding: "utf8",
    timeout: 15000,
  });
  assert.notEqual(result.status, 0, "Chrome ran inside the sandbox");
});

test("browser audit reports an unmanaged headless Chrome", { timeout: 60000, skip: process.platform !== "darwin" }, async (t) => {
  const home = temp(t);
  const chrome = "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome";
  if (!fs.existsSync(chrome)) {
    t.skip("Chrome is not installed");
    return;
  }
  const profile = fs.mkdtempSync(path.join(os.tmpdir(), "ratchet-audit-"));
  const child = spawn(chrome, [
    "--headless=new", "--disable-gpu", "--remote-debugging-port=0",
    `--user-data-dir=${profile}`, "about:blank",
  ], { detached: true, stdio: "ignore" });
  t.after(() => {
    try { process.kill(-child.pid, "SIGKILL"); } catch { /* already gone */ }
    try { fs.rmSync(profile, { recursive: true, force: true }); } catch { /* still held */ }
  });

  assert.ok(await waitFor(() => fs.existsSync(path.join(profile, "DevToolsActivePort")), 10000),
    "Chrome did not start");
  const result = cli(home, ["audit", "--json"], { RATCHET_BROWSER_AUDIT_AGE_MS: "0" });
  assert.equal(result.status, 0, result.stderr);
  const audit = JSON.parse(result.stdout);
  assert.ok(audit.unmanaged.some((item) => item.profile === profile),
    "audit did not see the headless Chrome");
});

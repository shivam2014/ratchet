// @ts-check
/**
 * One checkout, several sessions. T3 Code can run a lead and five delegates in
 * the same repo, so `task bind` is a read-modify-write on one contract file.
 * Without a lock, two workers that bind at the same time both read the old
 * alias list and the second save erases the first.
 *
 * The lock is a create-exclusive file in the state directory. It is short-lived
 * and only wraps contract metadata, never a tool call. A stale lock from a
 * crashed process is removed after `staleMs`.
 */
import fs from "node:fs";
import path from "node:path";
import { ensureDir, stateDir } from "./fsx.mjs";

const sleeper = new Int32Array(new SharedArrayBuffer(4));

function sleep(ms) {
  Atomics.wait(sleeper, 0, 0, ms);
}

export function withStateLock(root, fn, options = {}) {
  const timeoutMs = Number(options.timeoutMs ?? 5000);
  const staleMs = Number(options.staleMs ?? 30000);
  const file = path.join(stateDir(root), "state.lock");
  ensureDir(path.dirname(file));
  const started = Date.now();

  for (;;) {
    try {
      const fd = fs.openSync(file, "wx");
      fs.writeFileSync(fd, `${process.pid} ${Date.now()}\n`);
      fs.closeSync(fd);
      break;
    } catch (error) {
      if (error?.code !== "EEXIST") throw error;
      try {
        const stat = fs.statSync(file);
        if (Date.now() - stat.mtimeMs > staleMs) {
          fs.rmSync(file, { force: true });
          continue;
        }
      } catch {
        // The holder released it between the open and the stat; retry.
      }
      if (Date.now() - started > timeoutMs) {
        throw new Error(
          `ratchet state is locked: ${file}. Remove it if no ratchet process is running.`,
        );
      }
      sleep(10);
    }
  }

  try {
    return fn();
  } finally {
    fs.rmSync(file, { force: true });
  }
}

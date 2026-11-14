import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { BIN, tempRepo } from "./helpers.mjs";

test("contract: the write budget falls back to 120", (t) => {
  const dir = tempRepo(t, "ratchet-budget-", {
    name: "budget",
    scripts: { check: "node --version" },
  });
  const init = spawnSync(process.execPath, [BIN, "init"], { cwd: dir, encoding: "utf8" });
  assert.equal(init.status, 0, init.stderr);

  // A config from before the default moved has no maxWrites. The contract
  // should use the documented 120, not the old 60 fallback.
  const file = path.join(dir, ".ratchet", "config.json");
  const config = JSON.parse(fs.readFileSync(file, "utf8"));
  delete config.defaults.maxWrites;
  fs.writeFileSync(file, `${JSON.stringify(config, null, 2)}\n`);

  const start = spawnSync(
    process.execPath,
    [BIN, "task", "start", "--role", "coder", "--goal", "budget default", "--scope", "src/**", "--verify", "node --version"],
    { cwd: dir, encoding: "utf8" },
  );
  assert.equal(start.status, 0, start.stderr);

  const id = fs.readFileSync(path.join(dir, ".ratchet", "current"), "utf8").trim();
  const contract = JSON.parse(fs.readFileSync(path.join(dir, ".ratchet", "runs", id, "contract.json"), "utf8"));
  assert.equal(contract.budgets.maxWrites, 120);
  assert.equal(contract.budgets.maxFiles, 12);
});

import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { lockLocal, requireReleased } from "../build/services/api/local-storage.js";

async function workspace(t) {
  const dir = await mkdtemp(join(tmpdir(), "solvahana-guard-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  return dir;
}

test("embedded ownership survives contention and releases on process death", { timeout: 10000 }, async (t) => {
  const dir = await workspace(t);
  const owner = spawn(process.execPath, ["--input-type=module", "-e", `
    import { lockLocal } from "./build/services/api/local-storage.js";
    const unlock = await lockLocal(process.argv[1]);
    process.on("message", () => unlock());
    process.send("held");
  `, dir], { stdio: ["ignore", "ignore", "inherit", "ipc"] });
  const exited = once(owner, "exit");
  try {
    const [message] = await Promise.race([once(owner, "message"), exited]);
    assert.equal(message, "held");
    await assert.rejects(lockLocal(dir), /locked/);
    await assert.rejects(lockLocal(dir), /locked/);
  } finally {
    owner.kill("SIGKILL");
    await exited;
  }
  const release = await lockLocal(dir);
  await assert.rejects(lockLocal(dir), /locked/);
  release();
  const next = await lockLocal(dir);
  release();
  await assert.rejects(lockLocal(dir), /locked/);
  next();
});

test("legacy ownership and reconciliation holds fail closed", async (t) => {
  const dir = await workspace(t);
  await writeFile(join(dir, "restore.hold"), "extracting");
  await assert.rejects(requireReleased(dir), /Restore held/);
  await writeFile(join(dir, "database.lock"), String(process.pid));
  await assert.rejects(lockLocal(dir), /legacy PID/);
});

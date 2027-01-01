import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { once } from "node:events";
import { copyFile, mkdir, mkdtemp, realpath, rm, symlink } from "node:fs/promises";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { fileURLToPath } from "node:url";

const root = fileURLToPath(new URL("../", import.meta.url));
const dir = await mkdtemp(join(tmpdir(), "solvahana-test-"));
const server = createServer();
server.listen(0, "127.0.0.1");
await once(server, "listening");
const port = String(server.address().port);
const command = action => execFileSync(process.execPath, ["scripts/session.mjs", action, port], {
  cwd: dir, encoding: "utf8", stdio: "pipe", env: { PATH: process.env.PATH },
});
const owner = () => execFileSync("/usr/sbin/lsof", [
  "-nP", "-t", "-iTCP:" + port, "-sTCP:LISTEN",
], { encoding: "utf8", stdio: "pipe" }).trim();

try {
  await mkdir(join(dir, "scripts"));
  await copyFile(join(root, "scripts/session.mjs"), join(dir, "scripts/session.mjs"));
  for (const name of ["apps", "build", "db"])
    await symlink(join(root, name), join(dir, name));
  assert.throws(() => command("start"), /Port in use/);
  server.close();
  await once(server, "close");
  assert.match(command("start"), /Session ready/);
  const pid = owner();
  assert.match(pid, /^\d+$/);
  assert.match(command("start"), /Session ready/);
  assert.equal(owner(), pid);
  assert.equal(execFileSync("/usr/sbin/lsof", ["-a", "-p", pid, "-d", "cwd", "-Fn"],
    { encoding: "utf8" }).trim().split("\n").at(-1), "n" + await realpath(dir));
  process.kill(Number(pid), "SIGKILL");
  for (let i = 0; i < 60; i++) {
    await sleep(400);
    try {
      if (owner() !== pid && command("status").includes("Session ready")) break;
    } catch { /* launchd throttles restarts */ }
  }
  assert.match(command("status"), /Session ready/);
  assert.notEqual(owner(), pid);
  console.log("Verified port conflict, repeat start and recovery after SIGKILL.");
} finally {
  if (server.listening) server.close();
  command("stop");
  await rm(dir, { recursive: true, force: true });
}
assert.throws(owner);
console.log("Verified session shutdown.");

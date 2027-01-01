import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { access, lstat, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { fileURLToPath } from "node:url";

const root = fileURLToPath(new URL("../", import.meta.url));
const label = "local.solvahana." + createHash("sha256").update(root).digest("hex").slice(0, 20);
const domain = "gui/" + process.getuid?.();
const target = domain + "/" + label;
const run = (bin, ...args) => spawnSync(bin, args, { encoding: "utf8", timeout: 5000 });

function launch(...args) {
  const result = run("/bin/launchctl", ...args);
  if (result.status !== 0) throw Error("launchctl " + args[0] + " failed. Check your macOS login session.");
  return result.stdout;
}

function job() {
  const result = run("/bin/launchctl", "print", target);
  // Never print launchctl output. It may contain inherited environment data.
  if (result.status === 113 || result.stderr?.includes("Could not find service")) return null;
  if (result.status !== 0) throw Error("Cannot inspect the launchd session.");
  return { pid: result.stdout.match(/^\s*pid = (\d+)$/m)?.[1] };
}

function listener(port, pid) {
  const result = run("/usr/sbin/lsof", "-nP", "-t", "-a",
    ...(pid ? ["-p", pid] : []), "-iTCP:" + port, "-sTCP:LISTEN");
  if (result.status === 1 && !result.stderr) return false;
  if (result.status !== 0) throw Error("Cannot check local port ownership.");
  return true;
}

async function ready(port, pid) {
  if (!pid || !listener(port, pid)) return false;
  try {
    const response = await fetch("http://127.0.0.1:" + port + "/ready", {
      redirect: "error", signal: AbortSignal.timeout(1000),
    });
    return response.ok && (await response.json()).status === "ready" && job()?.pid === pid;
  } catch {
    return false;
  }
}

async function stop() {
  const active = job();
  if (!active) return;
  launch("bootout", target);
  for (let i = 0; i < 100; i++) {
    if (!job()) {
      if (!active.pid) return;
      try {
        process.kill(Number(active.pid), 0);
      } catch (error) {
        if (error.code === "ESRCH") return;
        throw error;
      }
    }
    await sleep(150);
  }
  throw Error("Shutdown not confirmed. Check the service before offline maintenance.");
}

async function start(port) {
  if (listener(port)) throw Error("Port in use. Stop the foreground server first.");
  const entry = join(root, "build/services/api/main.js");
  await access(entry);
  for (const name of ["restore.hold", "database.lock"]) {
    const file = await lstat(join(root, ".local", name)).catch(error => {
      if (error.code !== "ENOENT") throw error;
    });
    if (file && (name === "restore.hold" || !file.isDirectory()))
      throw Error("Resolve the restore hold or legacy database lock before startup.");
  }
  const dir = await mkdtemp(join(tmpdir(), "solvahana-session-"));
  try {
    const path = join(dir, label + ".plist");
    await writeFile(path, JSON.stringify({
      Label: label,
      WorkingDirectory: root,
      ProgramArguments: ["/usr/bin/env", "-i", "SOLVAHANA_NETWORK=mock", "PORT=" + port, process.execPath, entry],
      RunAtLoad: true,
      KeepAlive: { SuccessfulExit: false },
      ThrottleInterval: 10,
      ExitTimeOut: 15,
      Umask: 0o077,
    }), { mode: 0o600 });
    if (run("/usr/bin/plutil", "-convert", "xml1", path).status !== 0)
      throw Error("Cannot create launchd configuration.");
    launch("bootstrap", domain, path);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
  try {
    for (let i = 0; i < 80; i++) {
      if (await ready(port, job()?.pid)) return;
      await sleep(250);
    }
    throw Error("Startup timed out. Run npm run dev to diagnose.");
  } catch (error) {
    await stop();
    throw error;
  }
}

async function main([action, raw = "3400", ...extra]) {
  if (process.platform !== "darwin") throw Error("Session mode requires macOS. Use npm run dev.");
  if (!["start", "status", "stop"].includes(action) || extra.length ||
      !/^[1-9]\d{0,4}$/.test(raw) || Number(raw) > 65535)
    throw Error("Usage: npm run session -- start|status|stop [port]");
  if (action === "stop") {
    await stop();
    console.log("Session job stopped.");
    return;
  }
  const active = job();
  if (action === "start" && !active) {
    if (process.env.DATABASE_URL !== undefined || process.env.CONTAINER !== undefined)
      throw Error("Session mode supports only the embedded simulation.");
    await start(raw);
  } else if (!(await ready(raw, active?.pid))) {
    throw Error(active ? "Session not ready on this port." : "No session job for this checkout.");
  }
  console.log("Session ready at http://127.0.0.1:" + raw);
}

main(process.argv.slice(2)).catch(error => {
  console.error(error.message);
  process.exitCode = 1;
});

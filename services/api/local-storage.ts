import { lstat, mkdir } from "node:fs/promises";
import { join } from "node:path";

export async function lockLocal(dir: string) {
  // A directory at the legacy PID path keeps older servers from starting.
  // Never remove or replace the guard inode while another opener may exist.
  const path = join(dir, "database.lock");
  const busy = "Local database locked. Stop the running service before using the embedded database.";
  try {
    await mkdir(path, { mode: 0o700 });
  } catch (error: any) {
    if (error.code !== "EEXIST") throw error;
    if (!(await lstat(path)).isDirectory())
      throw Error(busy + " Check for a legacy PID file before upgrading.");
  }

  // This separate, empty database only holds an OS-backed file lock.
  // Closing the connection or losing the process releases it without cleanup.
  const { DatabaseSync } = await import("node:sqlite");
  const guard = new DatabaseSync(join(path, "guard.sqlite"));
  try {
    guard.exec("PRAGMA busy_timeout = 0; BEGIN EXCLUSIVE");
  } catch (error: any) {
    guard.close();
    if (error.errcode === 5 || error.errcode === 6) throw Error(busy);
    throw error;
  }
  let held = true;
  return () => {
    if (!held) return;
    guard.close();
    held = false;
  };
}

export async function requireReleased(dir: string) {
  try {
    await lstat(join(dir, "restore.hold"));
  } catch (error: any) {
    if (error.code === "ENOENT") return;
    throw error;
  }
  throw Error(
    "Restore held for reconciliation. Run npm run recovery -- inspect before startup.",
  );
}

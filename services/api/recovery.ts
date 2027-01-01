import { restoredState, restoreControls } from "./restore-review.js";
import { createCipheriv, createDecipheriv, randomBytes } from "node:crypto";
import { spawnSync } from "node:child_process";
import {
  lstat,
  mkdir,
  mkdtemp,
  rm,
  readFile,
  unlink,
  writeFile,
  open,
  link,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { hash } from "../../packages/core/index.js";
import { validCheckoutSecret } from "./config.js";
import { database, migrate } from "./database.js";
import { lockLocal, requireReleased } from "./local-storage.js";
import { displayState, volume } from "./reporting.js";

const magic = Buffer.from("SVBK01");
const maxSize = 256 * 1024 * 1024;
function backupKey(raw: string | undefined) {
  if (!raw || !/^([a-f0-9]{64})$/i.test(raw))
    throw Error("Set SOLVAHANA_BACKUP_KEY to 32 random bytes encoded as hex");
  return Buffer.from(raw, "hex");
}
function archive(dir: string, input?: Buffer) {
  const child = spawnSync(
    "tar",
    input ? ["-xzf", "-"] : ["-czf", "-", "pg", "link"],
    {
      cwd: dir,
      input,
      maxBuffer: maxSize,
      timeout: 120000,
      env: { PATH: process.env.PATH, COPYFILE_DISABLE: "1" },
    },
  );
  if (child.status !== 0 || child.error)
    throw Error(
      "Archive operation failed. Check tar, disk space and size limit.",
    );
  return child.stdout;
}
async function verifyFiles(dir: string) {
  if (
    !(await lstat(join(dir, "pg"))).isDirectory() ||
    !(await lstat(join(dir, "pg", "PG_VERSION"))).isFile() ||
    !(await lstat(join(dir, "link"))).isFile() ||
    !validCheckoutSecret(await readFile(join(dir, "link"), "utf8"))
  )
    throw Error("Incomplete embedded database");
}
async function save(dir: string, path: string, key: Buffer) {
  await requireReleased(dir);
  await verifyFiles(dir);
  const nonce = randomBytes(12);
  const cipher = createCipheriv("aes-256-gcm", key, nonce);
  cipher.setAAD(magic);
  const encrypted = Buffer.concat([
    magic,
    nonce,
    cipher.update(archive(dir)),
    cipher.final(),
    cipher.getAuthTag(),
  ]);
  if (encrypted.length > maxSize) throw Error("Backup exceeds size limit");
  const tmp = path + "." + randomBytes(10).toString("hex") + ".tmp";
  const file = await open(tmp, "wx", 0o600);
  try {
    try {
      await file.writeFile(encrypted);
      await file.sync();
    } finally {
      await file.close();
    }
    await link(tmp, path);
  } finally {
    await unlink(tmp);
  }
  return { saved: true, bytes: encrypted.length };
}
async function decrypt(path: string, key: Buffer) {
  const stat = await lstat(path);
  if (!stat.isFile() || stat.size > maxSize || stat.size < 35)
    throw Error("Invalid backup file");
  const bytes = await readFile(path);
  if (!bytes.subarray(0, 6).equals(magic))
    throw Error("Unsupported backup format");
  const cipher = createDecipheriv("aes-256-gcm", key, bytes.subarray(6, 18));
  cipher.setAAD(magic);
  cipher.setAuthTag(bytes.subarray(-16));
  return Buffer.concat([
    cipher.update(bytes.subarray(18, -16)),
    cipher.final(),
  ]);
}

async function reconcile(dir: string, approval?: string) {
  const marker = join(dir, "restore.hold");
  const hold = await readFile(marker, "utf8");
  if (!/^ready:[0-9a-f]{32}$/.test(hold)) throw Error("Incomplete restore");
  await verifyFiles(dir);
  const db = await database(undefined, join(dir, "pg"));
  try {
    await migrate(db);
    const report = await db.tx(async (q) => {
      await q("SET TRANSACTION ISOLATION LEVEL REPEATABLE READ");
      const state = await restoredState(
        q,
        await readFile(join(dir, "link"), "utf8"),
      );
      const [schema] = await q(
        "SELECT max(version) AS version FROM migrations",
      );
      const workspaces = [];
      for (const { id } of await q(
        "SELECT id FROM organizations ORDER BY id",
      )) {
        const totals = await volume(q, id);
        const unresolved = await q(
          `SELECT o.id,o.reference,o.kind,o.amount::text,o.mint,o.revision,p.id AS payment,
 ${displayState} AS state FROM orders o LEFT JOIN payments p ON p.tenant=o.tenant AND p.source=o.id
 WHERE o.tenant=$1 AND (${displayState}) IN ('Processing','ReviewRequired') ORDER BY o.id`,
          [id],
        );
        workspaces.push({
          tenant: id,
          controls: await restoreControls(q, id),
          totals,
          unresolved,
        });
      }
      const digest = hash(JSON.stringify([hold, state, workspaces]));
      const blocked = workspaces.some((w) => w.totals.reviewRequired !== "0");
      if (approval !== undefined) {
        if (blocked || approval !== digest) throw Error("Review mismatch");
        await q(
          "INSERT INTO audit(tenant,subject,event) SELECT id,id,'restore.reconciled' FROM organizations",
        );
      }
      return {
        schemaVersion: schema!.version as number,
        workspaces,
        blocked,
        review: blocked ? null : digest,
      };
    });
    return report;
  } finally {
    await db.close();
  }
}

async function offlineRecovery(dir: string, args: string[], rawKey?: string) {
  const [action, value] = args;
  const marker = join(dir, "restore.hold");
  if (
    args.length !== (action === "inspect" ? 1 : 2) ||
    !["save", "restore", "inspect", "release"].includes(action ?? "")
  )
    throw Error("Invalid arguments");
  let restored: Buffer | undefined;
  if (action === "restore") {
    restored = await decrypt(resolve(value!), backupKey(rawKey));
    await mkdir(dir, { mode: 0o700 });
  }
  const unlock = await lockLocal(dir);
  try {
    if (action === "save")
      return await save(dir, resolve(value!), backupKey(rawKey));
    if (restored) {
      await writeFile(marker, "extracting", { flag: "wx", mode: 0o600 });
      archive(dir, restored);
      await verifyFiles(dir);
      await writeFile(marker, "ready:" + randomBytes(16).toString("hex"));
    }
    const report = await reconcile(
      dir,
      action === "release" ? value : undefined,
    );
    if (action === "release") await unlink(marker);
    return { ...report, held: action !== "release" };
  } finally {
    unlock();
  }
}

// Reuse the real restore path, including the startup hold. Reopening the copy
// checks that migrations persisted and the reconciliation report is stable.
async function verifyArchive(path: string, rawKey?: string) {
  const root = await mkdtemp(join(tmpdir(), "solvahana-verify-"));
  try {
    const copy = join(root, "workspace");
    const restored = await offlineRecovery(copy, ["restore", path], rawKey);
    const reopened = await offlineRecovery(copy, ["inspect"]);
    if (
      !("held" in restored) ||
      !("held" in reopened) ||
      !restored.held ||
      !reopened.held ||
      JSON.stringify(restored) !== JSON.stringify(reopened)
    )
      throw Error("Unstable recovery report");
    const { workspaces, blocked, schemaVersion } = reopened;
    const count = (field: "processing" | "reviewRequired") =>
      workspaces
        .reduce((sum, w) => sum + BigInt(w.totals[field]), 0n)
        .toString();
    return {
      verified: !blocked,
      schemaVersion,
      workspaceCount: workspaces.length,
      processing: count("processing"),
      reviewRequired: count("reviewRequired"),
      blocked,
    };
  } finally {
    await rm(root, { recursive: true, force: true, maxRetries: 3 });
  }
}

export async function recovery(dir: string, args: string[], rawKey?: string) {
  if (args[0] !== "verify") return offlineRecovery(dir, args, rawKey);
  if (args.length !== 2 || !args[1]) throw Error("Expected verify ARCHIVE");
  return verifyArchive(args[1], rawKey);
}

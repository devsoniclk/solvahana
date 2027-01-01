import { randomUUID } from "node:crypto";
import { open, unlink, type FileHandle } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Database, Query } from "./database.js";
import { exportOrders } from "./reporting.js";

export async function prepareExport(
  db: Database,
  authorize: (q: Query) => Promise<string>,
  input: unknown,
  signal: AbortSignal,
) {
  let file: FileHandle | undefined;
  try {
    const report = await db.tx(async (q) => {
      const tenant = await authorize(q);
      signal.throwIfAborted();
      const path = join(tmpdir(), "solvahana-" + randomUUID() + ".csv");
      file = await open(path, "wx+", 0o600);
      // Remove the name before writing sensitive data. The descriptor stays valid
      // until the stream ends, the request disconnects or the process exits.
      await unlink(path);
      const output = file;
      return exportOrders(q, tenant, input, async (chunk) => {
        signal.throwIfAborted();
        await output.writeFile(chunk);
      });
    });
    signal.throwIfAborted();
    if (!file) throw Error("Export unavailable");
    const { size } = await file.stat();
    const stream = file.createReadStream({ start: 0, autoClose: true, signal });
    return { ...report, stream, size };
  } catch (error) {
    await file?.close();
    throw error;
  }
}

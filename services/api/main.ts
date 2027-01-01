import { policyCommand } from "./agent-policy.js";
import { configuration, validCheckoutSecret } from "./config.js";
import { monitorWorker } from "../worker/monitor.js";
import { lockLocal, requireReleased } from "./local-storage.js";
import { Failure } from "../../packages/core/index.js";
import { keyCommand } from "./key-command.js";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { database, migrate, provision } from "./database.js";
import { api } from "./api.js";
import { simulate } from "../worker/index.js";
import { secret } from "../../packages/core/index.js";
const env = process.env;
const keyMode = process.argv[2] === "--keys";
if (
  !keyMode &&
  process.argv.length > 2 &&
  (process.argv.length !== 3 ||
    !["--check-config", "--provision"].includes(process.argv[2]!))
) {
  console.error("Expected --check-config, --provision or --keys");
  process.exit(1);
}
let settings;
try {
  settings = configuration(env, keyMode);
} catch (error) {
  console.error(
    error instanceof Error ? error.message : "Invalid configuration",
  );
  process.exit(1);
}
if (process.argv[2] === "--check-config") {
  console.log(JSON.stringify(settings));
  process.exit(0);
}
const { local, host, port, pollMs, staleMs, delaySeconds } = settings;
if (local) {
  await mkdir(".local", { recursive: true, mode: 0o700 });
  const unlock = await lockLocal(".local");
  process.on("exit", unlock);
  await requireReleased(".local");
}
const db = await database(env.DATABASE_URL, ".local/pg");
await migrate(db);
if (keyMode) {
  try {
    const result = ["budget", "set-budget"].includes(process.argv[3] ?? "")
      ? await policyCommand(db, process.argv.slice(3))
      : await keyCommand(
          db,
          process.argv.slice(3),
          env.CONTAINER === "mock" ? "/tmp/solvahana-issued" : ".local/issued",
        );
    console.log(JSON.stringify(result, null, 2));
  } catch (error) {
    console.error(
      error instanceof Failure
        ? error.code
        : "Key command failed. Check arguments, database access and output permissions.",
    );
    process.exitCode = 1;
  } finally {
    await db.close();
  }
} else {
  let linkKey = env.CHECKOUT_SECRET;
  if (local) {
    try {
      linkKey = await readFile(".local/link", "utf8");
    } catch (e: any) {
      if (e.code !== "ENOENT") throw e;
      linkKey = secret();
      await writeFile(".local/link", linkKey, { mode: 0o600, flag: "wx" });
    }
  }
  if (!validCheckoutSecret(linkKey))
    throw Error("Set CHECKOUT_SECRET to 32 random bytes encoded as base64url");
  if (process.argv.includes("--provision")) {
    console.log(JSON.stringify(await provision(db, "Sandbox")));
    await db.close();
  } else {
    if (
      local &&
      (await db.tx(
        async (q) => !(await q("SELECT id FROM organizations LIMIT 1")).length,
      ))
    ) {
      await writeFile(
        ".local/keys.json",
        JSON.stringify(await provision(db, "Sandbox"), null, 2),
        { mode: 0o600, flag: "wx" },
      );
      console.log("Sandbox credentials saved in .local/keys.json");
    }
    const worker = monitorWorker(
      () => simulate(db),
      Date.now,
      undefined,
      staleMs,
    );
    const app = await api(
      db,
      linkKey,
      worker.status,
      delaySeconds,
      env.SOLVAHANA_METRICS_TOKEN,
    );
    const address = await app.listen({
      host,
      port,
    });
    console.log("SolVahana simulation listening at " + address);
    void worker.tick();
    const loop = setInterval(() => void worker.tick(), pollMs);
    let closing = false;
    async function stop() {
      if (closing) return;
      closing = true;
      clearInterval(loop);
      await Promise.all([app.close(), worker.stop()]);
      await db.close();
    }
    process.once("SIGTERM", stop);
    process.once("SIGINT", stop);
  }
}

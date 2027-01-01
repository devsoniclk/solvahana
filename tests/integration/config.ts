import test from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, readdirSync, rmdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { configuration } from "../../services/api/config.js";
import { monitorWorker } from "../../services/worker/monitor.js";

const mock = { SOLVAHANA_NETWORK: "mock" };
const external = {
  ...mock,
  DATABASE_URL: "postgres://user:private-marker@127.0.0.1:1/sandbox",
  CHECKOUT_SECRET: "a".repeat(43),
};

test("configuration rejects unsafe or ambiguous settings", () => {
  for (const patch of [
    { DATABASE_URL: "" },
    { DATABASE_URL: "http://example.org/mock" },
    { DATABASE_URL: "postgres://localhost" },
    { DATABASE_URL: "postgres://localhost/%zz" },
    { CHECKOUT_SECRET: "bad" },
    { CHECKOUT_SECRET: undefined },
    { PORT: "0" },
    { PORT: "65536" },
    { PORT: "3e3" },
    { CONTAINER: "yes" },
    { CONTAINER: "mock", PORT: "3401" },
    { SOLVAHANA_POLL_MS: "999" },
    { SOLVAHANA_POLL_MS: "60001" },
    { SOLVAHANA_POLL_MS: "1.5" },
    { SOLANA_RPC_URL: "unexpected" },
    { MULTIHOPPER_API_KEY: "unexpected" },
  ]) {
    assert.throws(() => configuration({ ...external, ...patch }));
  }
  assert.throws(() => configuration({ ...mock, CONTAINER: "mock" }));
  assert.throws(() =>
    configuration({ ...mock, CHECKOUT_SECRET: external.CHECKOUT_SECRET }),
  );
  assert.equal(
    configuration({ ...external, CONTAINER: "mock" }).host,
    "0.0.0.0",
  );
  assert.equal(
    configuration({ ...external, CHECKOUT_SECRET: undefined }, true).local,
    false,
  );
  assert.equal(configuration(mock).pollMs, 2500);
});

test("startup validates before database access and dry runs leave no state or secrets", () => {
  const cwd = mkdtempSync(join(tmpdir(), "solvahana-config-"));
  const script = resolve("build/services/api/main.js");
  for (const [env, flags, code] of [
    [mock, ["--check-config"], 0],
    [external, ["--check-config"], 0],
    [{ ...external, CHECKOUT_SECRET: "invalid-marker" }, [], 1],
    [{ ...external, DATABASE_URL: "private-marker" }, ["--check-config"], 1],
    [mock, ["--check-confg"], 1],
  ] as const) {
    const result = spawnSync(process.execPath, [script, ...flags], {
      cwd,
      env,
      timeout: 5000,
      encoding: "utf8",
    });
    assert.equal(result.status, code);
    assert.doesNotMatch(
      result.stdout + result.stderr,
      /private-marker|invalid-marker|a{43}|ECONNREFUSED/,
    );
    if (code === 0)
      assert.deepEqual(JSON.parse(result.stdout), configuration(env));
    else assert.match(result.stderr, /CHECKOUT_SECRET|DATABASE_URL|Expected/);
    assert.deepEqual(readdirSync(cwd), []);
  }
  rmdirSync(cwd);
});

test("slow worker cadence uses a longer stale window", async () => {
  const settings = configuration({ ...mock, SOLVAHANA_POLL_MS: "60000" });
  assert.equal(settings.delaySeconds, 120);
  assert.equal(settings.staleMs, 180000);
  let now = 0;
  const worker = monitorWorker(
    async () => 0,
    () => now,
    undefined,
    settings.staleMs,
  );
  await worker.tick();
  now = 179999;
  assert.equal(worker.status().state, "healthy");
  now++;
  assert.equal(worker.status().state, "stale");
  await worker.tick();
  assert.equal(worker.status().state, "healthy");
  await worker.stop();
});

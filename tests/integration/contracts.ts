import test from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { order } from "../../packages/core/index.js";
test("startup rejects production or missing mode before database access", () => {
  for (const env of [
    { SOLVAHANA_NETWORK: "mainnet" },
    {},
    { SOLVAHANA_NETWORK: "mock", NODE_ENV: "production" },
    { SOLVAHANA_NETWORK: "mock", MAINNET_ENABLED: "true" },
  ]) {
    const result = spawnSync(process.execPath, ["build/services/api/main.js"], {
      env,
      encoding: "utf8",
      timeout: 5000,
    });
    assert.equal(result.status, 1);
    assert.match(result.stderr, /Only isolated mock configuration/);
  }
});
test("unsigned integer boundaries preserve exact representation", () => {
  const input = {
    reference: "R1",
    mint: "MOCK_USD",
    recipient: "mock-merchant",
    expiry: "2030-02-28T12:00:00Z",
  };
  for (let width = 0n; width <= 65n; width++) {
    for (const n of [2n ** width - 1n, 2n ** width, 2n ** width + 1n]) {
      const result = order.safeParse({ ...input, amount: String(n) });
      assert.equal(result.success, n > 0n && n < 2n ** 64n);
      if (result.success) assert.equal(result.data.amount, n.toString());
    }
  }
  for (const amount of [
    "-0",
    "0.000001",
    " 1",
    "1 ",
    "1e5",
    "+1",
    "0xff",
    "００４",
    "1\n",
    "",
  ]) {
    assert.equal(order.safeParse({ ...input, amount }).success, false);
  }
});

test("worker ticks never overlap and shutdown waits for active work", async () => {
  const { monitorWorker, staleMs } =
    await import("../../services/worker/monitor.js");
  let time = 0,
    runs = 0,
    finished = false;
  let release!: (value: number) => void;
  const gate = new Promise<number>((resolve) => {
    release = resolve;
  });
  const worker = monitorWorker(
    () => {
      runs++;
      return gate;
    },
    () => time,
  );
  const first = worker.tick();
  const second = worker.tick();
  await Promise.resolve();
  assert.equal(runs, 1);
  time = staleMs;
  assert.equal(worker.status().state, "stale");
  const closing = worker.stop().then(() => {
    finished = true;
  });
  await Promise.resolve();
  assert.equal(finished, false);
  release(1);
  await Promise.all([first, second, closing]);
  await worker.tick();
  assert.equal(runs, 1);
  assert.equal(worker.status().state, "stopped");
});

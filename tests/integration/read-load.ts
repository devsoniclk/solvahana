import test from "node:test";
import assert from "node:assert/strict";
import { distribution, runReadLoad } from "../read-load.js";
import { api } from "../../services/api/api.js";
import { secret } from "../../packages/core/index.js";

test("read benchmark reports nearest-rank percentiles and validates each route", async () => {
  assert.equal(distribution([]), null);
  assert.deepEqual(
    distribution(Array.from({ length: 100 }, (_, i) => 100 - i)),
    { samples: 100, p50: 50, p95: 95, p99: 99, max: 100 },
  );
  await assert.rejects(runReadLoad(0));
  const run = await runReadLoad(1);
  assert.equal(run.planned, 100);
  assert.equal(run.successful, 100);
  assert.deepEqual(run.failures, {});
  assert.equal(run.latencyMs?.samples, 100);
  assert.equal(Object.keys(run.routesMs).length, 5);
  for (const stats of Object.values(run.routesMs))
    assert.equal(stats?.samples, 20);
});

test("rate limiting returns a bounded retry signal for a single client", async (t) => {
  const app = await api(
    {
      async tx() {
        throw Error("Unexpected database access");
      },
      async close() {},
    },
    secret(),
  );
  t.after(() => app.close());
  const get = (remoteAddress: string) =>
    app.inject({ url: "/health", remoteAddress });
  for (let i = 0; i < 120; i++)
    assert.equal((await get("192.0.2.1")).statusCode, 200);
  const limited = await get("192.0.2.1");
  assert.equal(limited.statusCode, 429);
  assert.equal(limited.json().code, "rate_limited");
  assert.equal(limited.json().retryable, true);
  const retry = Number(limited.headers["retry-after"]);
  assert.ok(retry > 0 && retry <= 60);
  assert.equal((await get("192.0.2.2")).statusCode, 200);
});

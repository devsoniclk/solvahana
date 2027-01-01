import test from "node:test";
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { api } from "../../services/api/api.js";
import { configuration } from "../../services/api/config.js";
import { secret } from "../../packages/core/index.js";
import type { Database } from "../../services/api/database.js";
import { monitorWorker } from "../../services/worker/monitor.js";

test("metrics require separate credentials and expose no request identifiers during outages", async (t) => {
  const token = randomBytes(32).toString("hex");
  const mock = { SOLVAHANA_NETWORK: "mock" };
  const enabled = { ...mock, SOLVAHANA_METRICS_TOKEN: token };
  assert.equal(configuration(mock).metricsEnabled, false);
  assert.equal(configuration(enabled).metricsEnabled, true);
  assert.ok(!JSON.stringify(configuration(enabled)).includes(token));
  for (const invalid of ["", secret(), token.slice(1)])
    assert.throws(() =>
      configuration({ ...mock, SOLVAHANA_METRICS_TOKEN: invalid }),
    );
  assert.throws(() =>
    configuration({ ...enabled, SOLVAHANA_BACKUP_KEY: token }),
  );
  let reads = 0;
  const db: Database = {
    async tx() {
      reads++;
      throw Error("private database error");
    },
    close: async () => {},
  };
  const disabled = await api(db, secret());
  t.after(() => disabled.close());
  assert.equal((await disabled.inject("/metrics")).statusCode, 404);
  let failing = true;
  const worker = monitorWorker(
    async () => {
      if (failing) throw Error("private worker error");
      return 0;
    },
    () => 1700000000000,
    () => {},
  );
  const app = await api(db, secret(), worker.status, 30, token);
  t.after(() => app.close());
  const scrape = (value: string) =>
    app.inject({
      url: "/metrics",
      headers: { authorization: "Bearer " + value },
    });
  assert.equal((await app.inject("/metrics")).statusCode, 401);
  assert.equal((await scrape(secret())).statusCode, 401);
  assert.equal((await scrape(randomBytes(32).toString("hex"))).statusCode, 401);
  const initial = await scrape(token);
  assert.equal(initial.statusCode, 200);
  assert.equal(reads, 0);
  assert.match(
    initial.headers["content-type"] as string,
    /text\/plain; version=0.0.4/,
  );
  assert.equal(initial.headers["cache-control"], "no-store");
  assert.match(
    initial.body,
    /solvahana_worker_last_success_timestamp_seconds 0\n/,
  );
  await worker.tick();
  assert.equal((await app.inject("/ready")).statusCode, 503);
  const capability = secret();
  const result = await app.inject(
    "/checkout/" + capability + "?reference=private-reference",
  );
  assert.equal(result.statusCode, 500);
  assert.equal(
    (
      await app.inject({
        method: "POST",
        url: "/checkout/" + capability + "/payments",
        payload: { simulate: true },
      })
    ).statusCode,
    500,
  );
  const failed = await scrape(token);
  assert.match(failed.body, /solvahana_worker_healthy 0\n/);
  assert.match(failed.body, /solvahana_worker_consecutive_failures 1\n/);
  for (const group of ["read", "probe", "write"]) {
    assert.ok(
      failed.body.includes(
        'solvahana_http_requests_total{group="' + group + '",status="5xx"} 1\n',
      ),
    );
    assert.ok(
      failed.body.includes(
        'solvahana_http_request_duration_seconds_bucket{group="' +
          group +
          '",le="+Inf"} 1\n',
      ),
    );
    assert.ok(
      failed.body.includes(
        'solvahana_http_request_duration_seconds_count{group="' +
          group +
          '"} 1\n',
      ),
    );
  }
  for (const value of [
    token,
    capability,
    "private",
    String(result.headers["x-request-id"]),
    "/checkout/",
  ])
    assert.ok(!failed.body.includes(value));
  assert.equal((await scrape(token)).body, failed.body);
  failing = false;
  await worker.tick();
  const healthy = await scrape(token);
  assert.match(healthy.body, /solvahana_worker_healthy 1\n/);
  assert.match(
    healthy.body,
    /solvahana_worker_last_success_timestamp_seconds 1700000000\n/,
  );
  assert.match(healthy.body, /solvahana_worker_consecutive_failures 0\n/);
});

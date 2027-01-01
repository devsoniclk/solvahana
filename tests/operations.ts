import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import type { TestContext } from "node:test";
import { database, migrate, provision } from "../services/api/database.js";
import { api } from "../services/api/api.js";
import { monitorWorker, staleMs } from "../services/worker/monitor.js";
import { simulate } from "../services/worker/index.js";
import { secret, hash } from "../packages/core/index.js";

export async function operations(t: TestContext) {
  const db = await database(process.env.TEST_DATABASE_URL);
  t.after(() => db.close());
  await migrate(db);
  const keys = await provision(db, "Operations");
  const other = await provision(db, "Other");
  let time = Date.now(),
    fail = false,
    alerts = 0;
  const worker = monitorWorker(
    async () => {
      if (fail) throw Error("internal-only");
      return simulate(db);
    },
    () => time,
    () => alerts++,
  );
  const app = await api(db, secret(), worker.status);
  t.after(() => app.close());
  const get = async (url: string, key?: string, status = 200) => {
    const res = await app.inject({
      url,
      headers: key ? { authorization: "Bearer " + key } : {},
    });
    assert.equal(res.statusCode, status, url);
    assert.ok(!res.body.includes("internal-only"));
    return res.json();
  };
  const report = "/v1/reports/operations";
  const orders = "/v1/reports/orders";
  await get(report, undefined, 401);
  await get("/ready", undefined, 503);
  await worker.tick();
  await get("/ready");
  time += staleMs;
  assert.equal((await get(report, keys.operator)).worker.state, "stale");
  await get("/ready", undefined, 503);
  await get("/health");
  fail = true;
  await worker.tick();
  await worker.tick();
  assert.equal(alerts, 1);
  const degraded = await get(report, keys.auditor);
  assert.equal(degraded.worker.state, "failed");
  assert.equal(degraded.worker.consecutiveFailures, 2);
  await get("/ready", undefined, 503);
  const actor = await db.tx(
    async (q) =>
      (
        await q("SELECT id,tenant FROM credentials WHERE verifier=$1", [
          hash(keys.operator!),
        ])
      )[0]!,
  );
  const ids = [randomUUID(), randomUUID(), randomUUID()];
  await db.tx(async (q) => {
    for (const [index, id] of ids.entries()) {
      await q(
        `INSERT INTO orders(id,tenant,creator,kind,reference,mint,amount,recipient,description,expiry,state,created)
 VALUES($1,$2,$3,'invoice',$4,'MOCK_USD',100,'mock-merchant','',now()+interval '1 day','Processing',now()-interval '1 hour')`,
        [id, actor.tenant, actor.id, "QUEUE-" + index],
      );
      if (index < 2)
        await q(
          `INSERT INTO payments(id,tenant,source,created) VALUES($1,$2,$3,now()-$4::integer*interval '1 second')`,
          [randomUUID(), actor.tenant, id, index === 0 ? 60 : 0],
        );
    }
    await q(
      `INSERT INTO orders(id,tenant,creator,kind,reference,mint,amount,recipient,description,expiry)
 SELECT gen_random_uuid(),$1,$2,'invoice','RECENT-'||n,'MOCK_USD',1,'mock-merchant','',now()+interval '1 day' FROM generate_series(1,101) n`,
      [actor.tenant, actor.id],
    );
  });
  const reviewCsv = await app.inject({
    url: "/v1/reports/export?state=ReviewRequired",
    headers: { authorization: "Bearer " + keys.auditor },
  });
  assert.equal(reviewCsv.statusCode, 200);
  assert.match(reviewCsv.body, /QUEUE-2/);
  assert.doesNotMatch(reviewCsv.body, /QUEUE-[01]/);
  assert.deepEqual(JSON.parse(String(reviewCsv.headers["x-export-summary"])), {
    rows: 1,
    incoming: "0",
    outgoing: "0",
    processing: 0,
    review: 1,
  });
  const processing = await get(
    "/v1/reports/volume?kind=invoice&state=Processing",
    keys.auditor,
  );
  assert.equal(processing.processing, "2");
  assert.equal(processing.reviewRequired, "0");
  const stats = (await get(report, keys.auditor)).queue;
  assert.equal(stats.pending, "2");
  assert.equal(stats.delayed, "1");
  assert.equal(stats.delaySeconds, 30);
  const slow = await api(db, secret(), worker.status, 120);
  t.after(() => slow.close());
  for (const url of [report, orders + "?queue=delayed"]) {
    const response = await slow.inject({
      url,
      headers: { authorization: "Bearer " + keys.auditor },
    });
    assert.equal(response.statusCode, 200);
    const body = response.json();
    if (url === report) {
      assert.equal(body.queue.delaySeconds, 120);
      assert.equal(body.queue.delayed, "0");
      assert.equal(body.queue.pending, "2");
    } else assert.deepEqual(body.orders, []);
  }
  assert.ok(stats.oldestPendingAt);
  assert.equal((await get(report, other.auditor)).queue.pending, "0");
  const first = await get(orders, keys.auditor);
  assert.equal(first.orders.length, 100);
  const last = await get(orders + "?before=" + first.next, keys.auditor);
  assert.equal(last.orders.length, 4);
  assert.equal(last.next, null);
  assert.equal(
    new Set([...first.orders, ...last.orders].map((o) => o.id)).size,
    104,
  );
  await get(orders + "?before=" + first.next, other.operator, 404);
  const delayed = await get(orders + "?queue=delayed", keys.auditor);
  assert.equal(delayed.orders[0].id, ids[0]);
  assert.equal(delayed.orders[0].paymentId, undefined);
  assert.equal(delayed.orders[0].pendingSince, stats.oldestPendingAt);
  const review = await get(orders + "?queue=review", keys.operator);
  assert.equal(review.orders.length, 1);
  assert.equal(review.orders[0].reviewReason, "missing_payment");
  assert.equal(
    (await get(orders + "?queue=review", other.operator)).orders.length,
    0,
  );
  assert.equal(
    (await get(orders + "?queue=pending&reference=QUEUE-1", keys.auditor))
      .orders.length,
    1,
  );
  for (const bad of [
    "queue=all",
    "limit=101",
    "before=1",
    "limit=0",
    "queue=pending&queue=review",
  ])
    await get(orders + "?" + bad, keys.operator, 400);
  fail = false;
  await worker.tick();
  await get("/ready");
  const recovered = await get(report, keys.operator);
  assert.equal(recovered.worker.state, "healthy");
  assert.equal(recovered.worker.consecutiveFailures, 0);
  assert.equal(recovered.queue.pending, "0");
  assert.equal(recovered.queue.oldestPendingAt, null);
  assert.equal(
    (await get(orders + "?queue=review", keys.operator)).orders.length,
    1,
  );
  await worker.stop();
  await get("/ready", undefined, 503);
}

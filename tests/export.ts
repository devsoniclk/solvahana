import assert from "node:assert/strict";
import type { TestContext } from "node:test";
import { hash, secret } from "../packages/core/index.js";
import {
  database,
  migrate,
  provision,
  type Database,
} from "../services/api/database.js";
import { api } from "../services/api/api.js";
import { exportOrders } from "../services/api/reporting.js";
import { prepareExport } from "../services/api/export.js";

export async function largeExport(t: TestContext) {
  const db = await database(process.env.TEST_DATABASE_URL);
  t.after(() => db.close());
  await migrate(db);
  const keys = await provision(db, "Bulk reporting");
  const tenant = await db.tx(async (q) => {
    const [actor] = await q(
      "SELECT id,tenant FROM credentials WHERE verifier=$1",
      [hash(keys.operator!)],
    );
    await q(
      `INSERT INTO orders(id,tenant,creator,kind,reference,mint,amount,recipient,description,expiry,created)
 SELECT gen_random_uuid(),$1,$2,'invoice','BULK-'||n,'MOCK_USD',n,'mock-merchant','private',now()+interval '1 day',now()
 FROM generate_series(1,1201) n`,
      [actor!.tenant, actor!.id],
    );
    return actor!.tenant;
  });
  const app = await api(db, secret());
  t.after(() => app.close());
  const response = await app.inject({
    url: "/v1/reports/export",
    headers: { authorization: "Bearer " + keys.auditor },
  });
  assert.equal(response.statusCode, 200);
  assert.equal(
    Number(response.headers["content-length"]),
    response.rawPayload.length,
  );
  assert.equal(
    JSON.parse(String(response.headers["x-export-summary"])).rows,
    1201,
  );
  const rows = response.body.split("\r\n").slice(1);
  assert.equal(rows.length, 1201);
  assert.equal(new Set(rows.map((line) => line.split(",")[3])).size, 1201);
  assert.ok(!response.body.includes("private"));
  const sizes: number[] = [];
  await db.tx(async (q) => {
    const result = await exportOrders(q, tenant, {}, async (chunk) => {
      sizes.push(chunk.split("\r\n").length - 1);
      if (sizes.length === 2)
        await q("UPDATE orders SET state='Cancelled' WHERE tenant=$1", [
          tenant,
        ]);
      assert.ok(!chunk.includes("Cancelled"));
    });
    assert.equal(result.summary.rows, 1201);
  });
  assert.deepEqual(sizes, [0, 500, 500, 201]);
  const controller = new AbortController();
  let fetches = 0;
  const interrupt: Database = {
    close: async () => {},
    tx: (fn) =>
      db.tx((q) =>
        fn(async (sql, args) => {
          const result = await q(sql, args);
          if (sql.startsWith("FETCH")) {
            fetches++;
            controller.abort();
          }
          return result;
        }),
      ),
  };
  await assert.rejects(
    prepareExport(interrupt, async () => tenant, {}, controller.signal),
    { name: "AbortError" },
  );
  assert.equal(fetches, 1);
  const retry = await prepareExport(
    db,
    async () => tenant,
    {},
    new AbortController().signal,
  );
  assert.equal(retry.summary.rows, 1201);
  let length = 0;
  for await (const chunk of retry.stream) length += chunk.length;
  assert.equal(length, retry.size);
  assert.equal(retry.stream.closed, true);
}

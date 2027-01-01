import assert from "node:assert/strict";
import type { TestContext } from "node:test";
import { randomUUID } from "node:crypto";
import { api } from "../services/api/api.js";
import { database, migrate, provision } from "../services/api/database.js";
import { secret } from "../packages/core/index.js";

export async function revisionHistory(t: TestContext) {
  const db = await database(process.env.TEST_DATABASE_URL);
  t.after(() => db.close());
  await migrate(db);
  const keys = await provision(db, "Revisions");
  const outsider = await provision(db, "Unrelated");
  const app = await api(db, secret());
  t.after(() => app.close());
  async function call(
    url: string,
    key: string | undefined,
    payload?: object,
    status = 200,
  ) {
    const result = await app.inject({
      url,
      method: payload ? "POST" : "GET",
      headers: {
        authorization: "Bearer " + key,
        "idempotency-key": randomUUID(),
      },
      payload,
    });
    assert.equal(result.statusCode, status, url + " " + result.body);
    return result.json();
  }
  const terms = {
    reference: "VERSIONS",
    amount: "100",
    description: "Original",
    expiry: new Date(Date.now() + 360000).toISOString(),
    mint: "MOCK_USD",
    recipient: "mock-merchant",
  };
  const { id } = await call("/v1/payouts", keys.operator, terms);
  const path = "/v1/payouts/" + id;
  const history = path + "/revisions";
  const review = async () => ({
    reviewHash: (await call(path, keys.approver)).reviewHash,
  });
  await call(path + "/approve", keys.approver, await review());
  const revise = async (amount: string) =>
    call(path + "/revise", keys.operator, {
      ...(await review()),
      terms: { ...terms, amount, description: "Changed " + amount },
    });
  await revise("18446744073709551615");
  const page = await call(history + "?limit=1", keys.auditor);
  assert.equal(page.currentRevision, 2);
  assert.equal(page.next, 2);
  assert.equal(page.revisions[0].amount, "18446744073709551615");
  assert.equal(page.revisions[0].approvedAt, null);
  await revise("101");
  const previous = await call(history + "?before=" + page.next, keys.approver);
  assert.equal(previous.currentRevision, 3);
  assert.equal(previous.next, null);
  assert.equal(previous.revisions.length, 1);
  const original = previous.revisions[0];
  assert.ok(Date.parse(original.approvedAt));
  assert.equal(original.description, "Original");
  assert.equal(original.amount, "100");
  assert.equal(original.expiry, terms.expiry);
  assert.deepEqual(Object.keys(original).sort(), [
    "amount",
    "approvedAt",
    "description",
    "expiry",
    "mint",
    "recipient",
    "recorded",
    "reference",
    "revision",
  ]);
  const all = await call(history, keys.operator);
  assert.deepEqual(
    all.revisions.map((v: any) => v.revision),
    [3, 2, 1],
  );
  assert.equal(all.revisions[1].amount, page.revisions[0].amount);
  assert.deepEqual(
    (await call(history + "?before=1", keys.auditor)).revisions,
    [],
  );
  await call(history, outsider.operator, undefined, 404);
  await call(history, undefined, undefined, 401);
  const invoice = await call("/v1/invoices", keys.operator, terms);
  await call(
    "/v1/payouts/" + invoice.id + "/revisions",
    keys.auditor,
    undefined,
    404,
  );
  for (const query of [
    "before=0",
    "before=2147483648",
    "before=2&before=1",
    "limit=51",
    "limit=-1",
    "tenant=other",
  ])
    await call(history + "?" + query, keys.auditor, undefined, 400);
}

import assert from "node:assert/strict";
import type { TestContext } from "node:test";
import { randomUUID } from "node:crypto";
import { database, migrate, provision } from "../services/api/database.js";
import { api } from "../services/api/api.js";
import { secret } from "../packages/core/index.js";
import { simulate } from "../services/worker/index.js";

export async function auditHistory(t: TestContext) {
  const db = await database(process.env.TEST_DATABASE_URL);
  t.after(() => db.close());
  await migrate(db);
  const keys = await provision(db, "Audit");
  const other = await provision(db, "Other");
  const app = await api(db, secret());
  t.after(() => app.close());
  const send = async (
    url: string,
    key?: string,
    body?: object,
    idem: string = randomUUID(),
  ) =>
    app.inject({
      url,
      method: body ? "POST" : "GET",
      headers: {
        "idempotency-key": idem,
        ...(key ? { authorization: "Bearer " + key } : {}),
      },
      payload: body,
    });
  const post = async (
    url: string,
    key: string | undefined,
    body: object,
    idem?: string,
  ) => {
    const res = await send(url, key, body, idem);
    assert.equal(res.statusCode, 200, url.split("/")[1]);
    return { ...res.json(), requestId: res.headers["x-request-id"] };
  };
  const history = "/v1/reports/audit";
  const input = {
    amount: "1240",
    reference: "AUD-1",
    recipient: "mock-merchant",
    mint: "MOCK_USD",
    expiry: new Date(Date.now() + 600000).toISOString(),
    description: "do-not-show-private-notes",
  };
  const invoice = await post(
    "/v1/invoices",
    keys.operator,
    input,
    "unique-audit-key",
  );
  await post("/v1/invoices", keys.operator, input, "unique-audit-key");
  const issue = "/v1/invoices/" + invoice.id + "/payment-requests";
  const link = await post(issue, keys.operator, {});
  const rotated = await post(
    issue + "/" + link.id + "/rotate",
    keys.operator,
    {},
  );
  const payment = await post(
    rotated.checkout.slice(2) + "/payments",
    undefined,
    { simulate: true },
  );
  await simulate(db);
  const path = history + "?orderId=" + invoice.id;
  const page1 = await send(path + "&limit=2", keys.auditor);
  assert.equal(page1.statusCode, 200);
  const cursor = page1.headers["x-next-cursor"];
  assert.equal(typeof cursor, "string");
  assert.equal(cursor, page1.json()[1].id);
  const payout = await post("/v1/payouts", keys.operator, input);
  const page2 = await send(path + "&limit=2&before=" + cursor, keys.auditor);
  const page3 = await send(
    path + "&limit=2&before=" + page2.headers["x-next-cursor"],
    keys.auditor,
  );
  assert.equal(page3.headers["x-next-cursor"], undefined);
  const rows = [...page1.json(), ...page2.json(), ...page3.json()];
  assert.equal(rows.length, 5);
  assert.deepEqual(
    rows.map((r) => r.subject),
    [invoice.id, payment.id, rotated.id, link.id, invoice.id],
  );
  assert.deepEqual(
    rows.map((r) => r.state),
    ["Simulated", "Processing", "Open", "Open", "Draft"],
  );
  assert.deepEqual(
    rows.map((r) => r.correlationId),
    [
      null,
      payment.requestId,
      rotated.requestId,
      link.requestId,
      invoice.requestId,
    ],
  );
  assert.deepEqual(
    rows.map((r) => r.credentialGeneration),
    [null, null, 1, 1, 1],
  );
  assert.ok(
    rows.every(
      (r) =>
        r.orderId === invoice.id &&
        r.kind === "invoice" &&
        r.reference === input.reference,
    ),
  );
  assert.deepEqual(
    (
      await send(history + "?correlationId=" + payment.requestId, keys.auditor)
    ).json(),
    [rows[1]],
  );
  assert.deepEqual(
    (
      await send(history + "?correlationId=" + payment.requestId, other.auditor)
    ).json(),
    [],
  );
  for (const value of [
    input.description,
    keys.operator!,
    rotated.checkout.slice(11),
    link.checkout.slice(11),
    "unique-audit-key",
    input.recipient,
  ]) {
    assert.ok(!JSON.stringify(rows).includes(value));
  }
  assert.equal((await send(path, other.auditor)).statusCode, 404);
  assert.equal((await send(path)).statusCode, 401);
  for (const bad of [
    "limit=0",
    "limit=101",
    "limit=01",
    "before=-1",
    "before=9223372036854775808",
    "orderId=untrusted",
    "correlationId=x",
    "limit=1&limit=2",
    "filter=unknown",
  ]) {
    assert.equal(
      (await send(history + "?" + bad, keys.operator)).statusCode,
      400,
      bad,
    );
  }
  const route = "/v1/payouts/" + payout.id;
  const { reviewHash } = (await send(route, keys.approver)).json();
  await post(route + "/approve", keys.approver, { reviewHash });
  await post(route + "/revise", keys.operator, {
    reviewHash,
    terms: { ...input, amount: "2000" },
  });
  const revisions = (
    await send(history + "?orderId=" + payout.id, keys.auditor)
  ).json();
  assert.deepEqual(
    revisions.map((e: { revision: number }) => e.revision),
    [2, 1, 1],
  );
  assert.deepEqual(
    revisions.map((e: { state: string }) => e.state),
    ["Draft", "Approved", "Draft"],
  );
  for (const frozen of [true, false])
    await post("/v1/organization/freeze", keys.approver, { frozen });
  const workspace = (await send(history + "?limit=2", keys.auditor)).json();
  assert.deepEqual(
    workspace.map((e: { frozen: boolean }) => e.frozen),
    [false, true],
  );
  await assert.rejects(
    db.tx((q) =>
      q("UPDATE audit SET event='overwritten' WHERE subject=$1", [invoice.id]),
    ),
  );
}

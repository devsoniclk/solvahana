import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import type { TestContext } from "node:test";
import { secret } from "../packages/core/index.js";
import { api } from "../services/api/api.js";
import { database, migrate, provision } from "../services/api/database.js";
import { issueCredential } from "../services/api/credentials.js";

export async function payoutStop(t: TestContext) {
  const db = await database(process.env.TEST_DATABASE_URL);
  t.after(() => db.close());
  await migrate(db);
  const keys = await provision(db, "Stopping payouts");
  const other = await provision(db, "Separate workspace");
  const app = await api(db, secret());
  t.after(() => app.close());
  const send = (
    url: string,
    key: string | undefined,
    payload?: object,
    idem: string = randomUUID(),
  ) =>
    app.inject({
      url,
      method: payload ? "POST" : "GET",
      headers: { authorization: "Bearer " + key, "idempotency-key": idem },
      payload,
    });
  async function call(
    url: string,
    key: string | undefined,
    payload?: object,
    status = 200,
    idem?: string,
  ) {
    const response = await send(url, key, payload, idem);
    assert.equal(response.statusCode, status, url + " " + response.body);
    return response.json();
  }
  const { operator, approver, auditor } = keys;
  const { tenant } = await call("/v1/access", operator);
  const peer = await db.tx((q) => issueCredential(q, tenant, "operator"));
  const terms = {
    amount: "100",
    mint: "MOCK_USD",
    recipient: "mock-merchant",
    expiry: new Date(Date.now() + 360000).toISOString(),
  };
  const root = "/v1/payouts/";
  const draft = async (reference: string) =>
    root + (await call("/v1/payouts", operator, { ...terms, reference })).id;
  const freeze = (frozen: boolean) =>
    call("/v1/organization/freeze", approver, { frozen });
  const review = async (path: string) => {
    const p = await call(path, auditor);
    return { expectedState: p.state, reviewHash: p.reviewHash };
  };
  const first = await draft("REJECT");
  const initial = await review(first);
  await call(first + "/reject", operator, initial, 403);
  await call(first + "/reject", other.approver, initial, 404);
  await call(first + "/withdraw", other.operator, initial, 404);
  await call(first + "/withdraw", peer.key, initial, 403);
  await call(first + "/withdraw", auditor, initial, 403);
  await call(first + "/reject", auditor, initial, 403);
  await call(
    first + "/reject",
    approver,
    { reviewHash: initial.reviewHash },
    400,
  );
  await call(first + "/revise", operator, {
    reviewHash: initial.reviewHash,
    terms: { ...terms, reference: "REJECT", amount: "101" },
  });
  await call(first + "/reject", approver, initial, 409);
  const revised = await review(first);
  const second = await draft("WITHDRAW");
  const before = await review(second);
  await call(second + "/approve", approver, { reviewHash: before.reviewHash });
  await call(second + "/withdraw", operator, before, 409);
  const approved = await review(second);
  await call(second + "/reject", approver, approved, 409);
  await freeze(true);
  for (const [path, action, key, body] of [
    [first, "reject", approver, revised],
    [second, "withdraw", operator, approved],
  ] as const) {
    const idem = randomUUID();
    for (let n = 0; n < 2; n++)
      await call(path + "/" + action, key, body, 200, idem);
    assert.equal((await review(path)).expectedState, "Cancelled");
    const events = await call(
      "/v1/reports/audit?orderId=" + path.slice(root.length),
      auditor,
    );
    const decisions = events.filter((event: any) =>
      event.event.endsWith("/" + action),
    );
    assert.equal(decisions.length, 1);
    assert.equal(decisions[0].state, "Cancelled");
  }
  await freeze(false);
  for (const path of [first, second]) {
    const { reviewHash } = await review(path);
    await call(path + "/approve", approver, { reviewHash }, 409);
    await call(path + "/prepare", operator, { reviewHash }, 409);
  }
  const race = await draft("RACE");
  const { reviewHash } = await review(race);
  await call(race + "/approve", approver, { reviewHash });
  const current = await review(race);
  const responses = await Promise.all([
    send(race + "/prepare", operator, { reviewHash }),
    send(race + "/withdraw", operator, current),
  ]);
  assert.deepEqual(responses.map((r) => r.statusCode).sort(), [200, 409]);
  const payments = await db.tx((q) =>
    q("SELECT source FROM payments WHERE tenant=$1", [tenant]),
  );
  assert.equal(payments.length, responses[0].statusCode === 200 ? 1 : 0);
  assert.equal(
    (await review(race)).expectedState,
    payments.length ? "Processing" : "Cancelled",
  );
}

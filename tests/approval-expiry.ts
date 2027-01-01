import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import type { TestContext } from "node:test";
import { secret } from "../packages/core/index.js";
import { api } from "../services/api/api.js";
import { database, migrate, provision } from "../services/api/database.js";
import { issueCredential } from "../services/api/credentials.js";

import { simulate } from "../services/worker/index.js";

export async function approvalExpiry(t: TestContext) {
  const db = await database(process.env.TEST_DATABASE_URL);
  t.after(() => db.close());
  await migrate(db);
  const keys = await provision(db, "Expiry");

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
  const temporary = await db.tx((q) => issueCredential(q, tenant, "approver"));
  const expire = (id: string) =>
    db.tx((q) =>
      q(
        "UPDATE credentials SET expires=clock_timestamp()-interval '1 second' WHERE id=$1",
        [id],
      ),
    );
  const limit = (amount: number) =>
    db.tx((q) =>
      q("UPDATE organizations SET daily_limit=$2 WHERE id=$1", [
        tenant,
        amount,
      ]),
    );
  await limit(100);
  const first = await draft("FIRST");
  const second = await draft("SECOND");
  const review = (path: string) => call(path, auditor);
  const original = { reviewHash: (await review(first)).reviewHash };
  await call(first + "/approve", temporary.key, original);
  assert.equal((await review(second)).allowed, false);
  await expire(temporary.id);
  assert.equal((await review(first)).approverActive, false);
  await call(first + "/prepare", operator, original, 409);
  assert.equal((await review(second)).allowed, true);
  await freeze(true);
  await Promise.all([simulate(db), simulate(db)]);
  const reset = await review(first);
  assert.equal(reset.state, "Draft");
  assert.equal(reset.revision, 2);
  assert.notEqual(reset.reviewHash, original.reviewHash);
  const events = await call(
    "/v1/reports/audit?orderId=" + first.slice(root.length),
    auditor,
  );
  assert.equal(
    events.filter((e: any) => e.event === "payout.credential_inactive").length,
    1,
  );
  const history = await call(first + "/revisions", auditor);
  assert.ok(history.revisions.find((r: any) => r.revision === 1).approvedAt);
  await freeze(false);
  await call(first + "/approve", approver, original, 409);
  const fresh = { reviewHash: reset.reviewHash };
  await call(first + "/approve", approver, fresh);
  await call(first + "/prepare", operator, fresh);
  await limit(200);
  const pending = { reviewHash: (await review(second)).reviewHash };
  await call(second + "/approve", approver, pending);
  await expire((await call("/v1/access", operator)).id);
  assert.equal((await review(second)).creatorActive, false);
  await call(second + "/prepare", peer.key, pending, 409);
  await simulate(db);
  assert.equal((await review(second)).state, "Draft");
  await call(
    second + "/approve",
    approver,
    { reviewHash: (await review(second)).reviewHash },
    409,
  );
  assert.equal((await review(first)).state, "Simulated");
  await limit(100);
  assert.equal((await review(second)).allowed, false);
}

import { strict as assert } from "node:assert";
import type { TestContext } from "node:test";
import { mkdtemp, readFile, rm, stat } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { randomUUID } from "node:crypto";
import { api } from "../services/api/api.js";
import { database, migrate, provision } from "../services/api/database.js";
import {
  changeCredential,
  listCredentials,
  type Delivery,
} from "../services/api/credentials.js";
import { keyCommand } from "../services/api/key-command.js";
import { hash, secret } from "../packages/core/index.js";

export async function credentialLifecycle(t: TestContext) {
  const db = await database(process.env.TEST_DATABASE_URL);
  t.after(() => db.close());
  await migrate(db);
  const keys = await provision(db, "Keys");
  const other = await provision(db, "Other");
  const app = await api(db, secret());
  t.after(() => app.close());
  const dir = await mkdtemp(join(tmpdir(), "solvahana-key-test-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const call = async (
    path: string,
    key: string | undefined,
    payload?: object,
    status = 200,
    idem: string = randomUUID(),
  ) => {
    const result = await app.inject({
      url: path,
      method: payload ? "POST" : "GET",
      headers: { authorization: "Bearer " + key, "idempotency-key": idem },
      payload,
    });
    assert.equal(result.statusCode, status, path);
    return result.json();
  };
  const access = "/v1/access";
  await call(access, undefined, undefined, 401);
  const op = await call(access, keys.operator);
  const ap = await call(access, keys.approver);
  const b = await call(access, other.operator);
  assert.equal(op.generation, 1);
  assert.equal(op.workspace, "Keys");
  for (const value of [keys.operator!, hash(keys.operator!)]) {
    assert.ok(!JSON.stringify(op).includes(value));
    assert.ok(!JSON.stringify(await listCredentials(db)).includes(value));
  }
  const input = {
    reference: "KEY-1",
    amount: "50",
    mint: "MOCK_USD",
    recipient: "mock-merchant",
    expiry: new Date(Date.now() + 600000).toISOString(),
  };
  const payout = (
    await call("/v1/payouts", keys.operator, input, 200, "original-draft")
  ).id;
  const path = "/v1/payouts/" + payout;
  const first = await call(path, keys.operator);
  await call(path + "/approve", keys.approver, {
    reviewHash: first.reviewHash,
  });
  const rotate = {
    action: "rotate" as const,
    id: op.id,
    tenant: op.tenant,
    generation: 1,
  };
  await assert.rejects(
    changeCredential(db, { ...rotate, tenant: b.tenant }, async () =>
      assert.fail(),
    ),
    /unknown_credential/,
  );
  await assert.rejects(
    changeCredential(db, rotate, async () => {
      throw Error("delivery failed");
    }),
    /delivery failed/,
  );
  assert.equal((await call(path, keys.operator)).state, "Approved");
  const attempts = await Promise.allSettled(
    [1, 2].map(() => keyCommand(db, ["rotate", op.tenant, op.id, "1"], dir)),
  );
  assert.equal(attempts.filter((r) => r.status === "fulfilled").length, 1);
  const success = attempts.find((r) => r.status === "fulfilled")!;
  assert.ok(!Array.isArray(success.value));
  const output = success.value.output!;
  assert.equal(success.value.resetApprovals, 1);
  assert.equal((await stat(output)).mode & 0o777, 0o600);
  const delivered: Delivery = JSON.parse(await readFile(output, "utf8"));
  assert.ok(!JSON.stringify(success.value).includes(delivered.key));
  await call(access, keys.operator, undefined, 401);
  const newOp = await call(access, delivered.key);
  assert.equal(newOp.id, op.id);
  assert.equal(newOp.generation, 2);
  assert.deepEqual(newOp.scopes, op.scopes);
  assert.equal(
    (await call("/v1/payouts", delivered.key, input, 200, "original-draft")).id,
    payout,
  );
  const updated = await call(path, delivered.key);
  assert.equal(updated.revision, 2);
  assert.equal(updated.state, "Draft");
  await call(
    path + "/approve",
    keys.approver,
    { reviewHash: first.reviewHash },
    409,
  );
  await call(path + "/revise", delivered.key, {
    reviewHash: updated.reviewHash,
    terms: { ...input, amount: "60" },
  });
  const active = await call(path, delivered.key);
  await call(path + "/approve", keys.approver, {
    reviewHash: active.reviewHash,
  });
  await assert.rejects(
    keyCommand(db, ["revoke", op.tenant, op.id, "1"], dir),
    /stale_generation/,
  );
  await keyCommand(db, ["revoke", ap.tenant, ap.id, "1"], dir);
  await call(access, keys.approver, undefined, 401);
  await call(
    path + "/prepare",
    delivered.key,
    { reviewHash: active.reviewHash },
    409,
  );
  await assert.rejects(
    keyCommand(db, ["rotate", ap.tenant, ap.id, "1"], dir),
    /credential_revoked/,
  );
  await assert.rejects(keyCommand(db, ["issue", op.tenant, "admin"], dir));
  await assert.rejects(
    keyCommand(db, ["issue", op.tenant, "auditor", "extra"], dir),
  );
  const issued = await keyCommand(db, ["issue", op.tenant, "auditor"], dir);
  assert.ok(!Array.isArray(issued));
  const auditKey: Delivery = JSON.parse(await readFile(issued.output!, "utf8"));
  assert.deepEqual((await call(access, auditKey.key)).scopes, ["reports:read"]);
  await call("/v1/invoices", auditKey.key, input, 403);
  await call("/v1/organization/freeze", auditKey.key, { frozen: true }, 403);
  const audit = await call("/v1/reports/audit", auditKey.key);
  for (const event of [
    "credential.issued",
    "credential.revoked",
    "credential.rotated",
    "payout.credential_review_required",
  ]) {
    assert.ok(audit.some((e: { event: string }) => e.event === event));
  }
  assert.ok(!JSON.stringify(audit).includes(delivered.key));
  await db.tx((q) =>
    q(
      "UPDATE credentials SET expires=clock_timestamp()-interval '1 day' WHERE id=$1",
      [auditKey.id],
    ),
  );
  await call(access, auditKey.key, undefined, 401);
  const renewed = await keyCommand(
    db,
    ["rotate", op.tenant, auditKey.id, "1"],
    dir,
  );
  assert.ok(!Array.isArray(renewed));
  const replacement: Delivery = JSON.parse(
    await readFile(renewed.output!, "utf8"),
  );
  assert.equal((await call(access, replacement.key)).generation, 2);
}

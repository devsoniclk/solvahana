import { auditPage } from "../../services/api/audit.js";
import { checkoutDetails } from "../../services/api/links.js";
import {
  paymentRecord,
  volume,
  orderQuery,
  exportOrders,
} from "../../services/api/reporting.js";
import { simulate } from "../../services/worker/index.js";
import test from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import { database, migrate, provision } from "../../services/api/database.js";
import { hash } from "../../packages/core/index.js";
import { reviewPayout } from "../../services/api/payouts.js";

test("upgrade invalidates legacy approvals and expired reservations no longer count", async (t) => {
  const db = await database();
  t.after(() => db.close());
  const sql = await readFile("db/migrations/001.sql", "utf8");
  await db.tx(async (q) => {
    await q(
      "CREATE TABLE migrations(version int primary key, checksum text NOT NULL)",
    );
    for (const s of sql.split(/;\s*\n(?=CREATE |$)/).filter((x) => x.trim()))
      await q(s);
    await q("INSERT INTO migrations VALUES (1,$1)", [hash(sql)]);
  });
  const keys = await provision(db, "Upgrade");
  const id = randomUUID();
  const tenant = await db.tx(async (q) => {
    const [row] = await q(
      `INSERT INTO orders(id,tenant,creator,kind,reference,mint,amount,recipient,description,expiry,state,approved_by,approved_at)
 SELECT $1,c.tenant,c.id,'payout','legacy','MOCK_USD',100,'mock-merchant','',now()+interval '1 day','Approved',a.id,now()
 FROM credentials c JOIN credentials a ON c.tenant=a.tenant WHERE c.verifier=$2 AND a.verifier=$3 RETURNING tenant`,
      [id, hash(keys.operator!), hash(keys.approver!)],
    );
    return row!.tenant;
  });
  // Before the worker fix, an invoice could be marked simulated without
  // a matching completion timestamp. Do not silently certify it on upgrade.
  const legacyLink = randomUUID();
  const legacyToken = randomUUID();
  const legacyPayment = randomUUID();
  const legacyOrder = randomUUID();
  await db.tx(async (q) => {
    await q(
      `INSERT INTO orders(id,tenant,creator,kind,reference,mint,amount,recipient,description,expiry,state)
    SELECT $1,tenant,creator,'invoice','unmatched',mint,amount,recipient,description,expiry,'Simulated' FROM orders WHERE id=$2`,
      [legacyOrder, id],
    );
    await q(
      "INSERT INTO links(id,tenant,invoice,verifier) VALUES($1,$2,$3,$4)",
      [legacyLink, tenant, legacyOrder, hash(legacyToken)],
    );
    await q("INSERT INTO payments(id,tenant,source) VALUES($1,$2,$3)", [
      legacyPayment,
      tenant,
      legacyOrder,
    ]);
  });
  await db.tx((q) =>
    q(
      "INSERT INTO audit(tenant,subject,event) VALUES($1,$2,'/v1/invoices/:id/payment-requests'),($1,$3,'/checkout/:token/payments')",
      [tenant, legacyLink, legacyPayment],
    ),
  );
  await migrate(db);
  const old = await db.tx((q) =>
    auditPage(q, tenant, { orderId: legacyOrder }),
  );
  assert.deepEqual(
    old.rows.map((r) => r.subject),
    [legacyPayment, legacyLink],
  );
  assert.ok(
    old.rows.every(
      (r) =>
        r.revision === null &&
        r.state === null &&
        r.correlationId === null &&
        r.credentialGeneration === null,
    ),
  );
  assert.equal(await simulate(db), 0);
  await db.tx(async (q) => {
    assert.equal(
      (await checkoutDetails(q, legacyToken, false)).state,
      "ReviewRequired",
    );
    const record = await paymentRecord(q, tenant, legacyPayment);
    assert.equal(record.state, "ReviewRequired");
    const totals = await volume(q, tenant);
    assert.equal(totals.simulated, "0");
    assert.equal(totals.reviewRequired, "1");
    let csv = "";
    const { summary } = await exportOrders(q, tenant, {}, async (chunk) => {
      csv += chunk;
    });
    assert.match(csv, /ReviewRequired/);
    assert.equal(summary.review, 1);
    const [row] = await q(orderQuery([]) + " AND o.id=$2", [
      tenant,
      legacyOrder,
    ]);
    assert.equal(row!.state, "ReviewRequired");
  });
  await migrate(db);
  await db.tx(async (q) => {
    const legacy = await reviewPayout(q, tenant, id);
    assert.equal(legacy.details.state, "Draft");
    assert.equal(legacy.approved_by, null);
    assert.equal(
      (
        await q(
          "SELECT id FROM audit WHERE subject=$1 AND event='payout.review_required'",
          [id],
        )
      ).length,
      1,
    );
    assert.equal(
      (await q("SELECT payout FROM payout_revisions WHERE payout=$1", [id]))
        .length,
      1,
    );
    await q("UPDATE organizations SET daily_limit=100 WHERE id=$1", [tenant]);
    await q(
      `INSERT INTO orders(id,tenant,creator,kind,reference,mint,amount,recipient,description,expiry,state)
 SELECT $1,tenant,creator,kind,'expired',mint,amount,recipient,description,now()-interval '1 day','Approved' FROM orders WHERE id=$2`,
      [randomUUID(), id],
    );
    assert.equal((await reviewPayout(q, tenant, id)).details.allowed, true);
  });
  await assert.rejects(
    db.tx((q) => q("DELETE FROM payout_revisions WHERE payout=$1", [id])),
  );
  await db.tx((q) =>
    q("UPDATE migrations SET checksum='changed' WHERE version=2"),
  );
  await assert.rejects(migrate(db), /checksum/);
});

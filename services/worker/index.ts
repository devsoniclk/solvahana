import { validParticipants } from "../api/participants.js";
import type { Database } from "../api/database.js";
export async function simulate(db: Database) {
  const settled = await db.tx(async (q) => {
    const jobs = await q(
      "SELECT p.* FROM payments p JOIN orders o ON o.id=p.source AND o.tenant=p.tenant WHERE p.simulated_at IS NULL AND o.state='Processing' ORDER BY p.created LIMIT 50 FOR UPDATE OF p SKIP LOCKED",
    );
    let completed = 0;
    for (const job of jobs) {
      const ids = [job.tenant, job.source];
      const advanced = await q(
        "UPDATE orders SET state='Simulated' WHERE tenant=$1 AND id=$2 AND state='Processing' RETURNING id",
        ids,
      );
      if (!advanced.length) continue;
      completed++;
      await q(
        "UPDATE payments SET simulated_at=clock_timestamp() WHERE tenant=$1 AND source=$2",
        ids,
      );
      await q(
        "INSERT INTO audit(tenant,subject,event) VALUES($1,$2,'mock.completed')",
        ids,
      );
    }
    return completed;
  });
  // Keep settlement committed even if the maintenance transaction fails.
  await db.tx((q) =>
    q(`WITH stale AS (
    SELECT candidate.id FROM orders candidate
    JOIN organizations org ON org.id=candidate.tenant
    WHERE candidate.kind='payout' AND candidate.state='Approved'
    AND NOT ${validParticipants("candidate")}
    AND NOT EXISTS (SELECT 1 FROM payments p WHERE p.tenant=candidate.tenant AND p.source=candidate.id)
    ORDER BY candidate.id LIMIT 50 FOR UPDATE OF org,candidate SKIP LOCKED
  ), reset AS (
    UPDATE orders o SET state='Draft',revision=o.revision+1,approved_by=NULL,approved_at=NULL
    FROM stale WHERE o.id=stale.id AND o.state='Approved' RETURNING o.id,o.tenant
  ) INSERT INTO audit(tenant,subject,event)
    SELECT tenant,id,'payout.credential_inactive' FROM reset`),
  );
  return settled;
}

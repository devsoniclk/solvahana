import { randomUUID } from "node:crypto";
import { hash, requireThat, secret } from "../../packages/core/index.js";
import type { Database, Query } from "./database.js";

export const roles = {
  operator: [
    "invoices:read",
    "invoices:write",
    "payouts:write",
    "payouts:prepare",
    "payments:read",
    "reports:read",
  ],
  approver: ["payouts:approve", "reports:read", "freeze"],
  auditor: ["reports:read"],
  agent: ["agent:propose"],
};
type Role = keyof typeof roles;

export async function issueCredential(q: Query, tenant: string, role: Role) {
  const id = randomUUID(),
    key = secret();
  await q(
    `INSERT INTO credentials(id,tenant,verifier,scopes,expires)
 VALUES($1,$2,$3,$4,clock_timestamp()+interval '30 days')`,
    [id, tenant, hash(key), roles[role]],
  );
  await q(
    "INSERT INTO audit(tenant,subject,event) VALUES($1,$2,'credential.issued')",
    [tenant, id],
  );
  return { id, key };
}

export async function listCredentials(db: Database) {
  return db.tx((q) =>
    q(`SELECT o.name,c.tenant,c.id,c.generation,c.scopes,c.expires,c.revoked,
 CASE WHEN c.revoked IS NOT NULL THEN 'revoked' WHEN c.expires<=clock_timestamp() THEN 'expired' ELSE 'active' END AS status
 FROM credentials c JOIN organizations o ON o.id=c.tenant ORDER BY c.tenant,c.id`),
  );
}

type Change =
  | { action: "issue"; tenant: string; role: Role }
  | {
      action: "rotate" | "revoke";
      tenant: string;
      id: string;
      generation: number;
    };
export type Delivery = {
  tenant: string;
  id: string;
  generation: number;
  key: string;
};

export async function changeCredential(
  db: Database,
  change: Change,
  deliver: (data: Delivery) => Promise<void>,
) {
  const { tenant, action } = change;
  return db.tx(async (q) => {
    const [org] = await q(
      "SELECT id FROM organizations WHERE id=$1 FOR UPDATE",
      [tenant],
    );
    requireThat(org, 404, "unknown_workspace");
    if (change.action === "issue") {
      const { id, key } = await issueCredential(q, tenant, change.role);
      await deliver({ tenant, id, generation: 1, key });
      return { action, tenant, id, generation: 1, resetApprovals: 0 };
    }
    const { id, generation } = change;
    const [row] = await q(
      "SELECT generation,revoked FROM credentials WHERE tenant=$1 AND id=$2 FOR UPDATE",
      [tenant, id],
    );
    requireThat(row, 404, "unknown_credential");
    requireThat(!row.revoked, 409, "credential_revoked");
    requireThat(row.generation === generation, 409, "stale_generation");
    if (action === "rotate") {
      const key = secret();
      await q(
        `UPDATE credentials SET verifier=$3,generation=generation+1,
 expires=clock_timestamp()+interval '30 days' WHERE tenant=$1 AND id=$2`,
        [tenant, id, hash(key)],
      );
      await deliver({ tenant, id, generation: generation + 1, key });
    } else {
      await q(
        "UPDATE credentials SET revoked=clock_timestamp() WHERE tenant=$1 AND id=$2",
        [tenant, id],
      );
    }
    // New revision keeps the prior decision in history but releases its reservation.
    const reset = await q(
      `UPDATE orders SET state='Draft',revision=revision+1,approved_by=NULL,approved_at=NULL
 WHERE tenant=$1 AND kind='payout' AND state='Approved' AND (creator=$2 OR approved_by=$2) RETURNING id`,
      [tenant, id],
    );
    for (const order of reset)
      await q(
        "INSERT INTO audit(tenant,subject,event) VALUES($1,$2,'payout.credential_review_required')",
        [tenant, order.id],
      );
    await q("INSERT INTO audit(tenant,subject,event) VALUES($1,$2,$3)", [
      tenant,
      id,
      action === "rotate" ? "credential.rotated" : "credential.revoked",
    ]);
    return {
      action,
      tenant,
      id,
      generation: action === "rotate" ? generation + 1 : generation,
      resetApprovals: reset.length,
    };
  });
}

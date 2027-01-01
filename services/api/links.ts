import { displayState } from "./reporting.js";
import { randomUUID } from "node:crypto";
import { capability, hash, requireThat } from "../../packages/core/index.js";
import type { Query } from "./database.js";

export type LinkAction = "issue" | "recover" | "revoke" | "rotate";

export async function changeLink(
  q: Query,
  secret: string,
  actor: { tenant: string; frozen: boolean },
  invoice: string,
  action: LinkAction,
  previous?: string,
) {
  const { tenant, frozen } = actor;
  requireThat(!frozen || action === "revoke", 403, "frozen");
  const [order] = await q(
    `SELECT state,expiry>clock_timestamp() AS valid FROM orders
 WHERE tenant=$1 AND id=$2 AND kind='invoice' FOR UPDATE`,
    [tenant, invoice],
  );
  requireThat(
    order?.valid && order.state === (action === "issue" ? "Draft" : "Open"),
    409,
    "unavailable",
  );
  if (action !== "issue") {
    const [link] = await q(
      "SELECT id FROM links WHERE tenant=$1 AND invoice=$2 AND id=$3 AND revoked IS NULL FOR UPDATE",
      [tenant, invoice, previous],
    );
    requireThat(link, 409, "link_changed");
    if (action === "recover") return link.id as string;
    await q("UPDATE links SET revoked=clock_timestamp() WHERE id=$1", [
      link.id,
    ]);
    if (action === "revoke") {
      await q("UPDATE orders SET state='Draft' WHERE tenant=$1 AND id=$2", [
        tenant,
        invoice,
      ]);
      return link.id as string;
    }
  }
  if (action === "issue")
    await q("UPDATE orders SET state='Open' WHERE tenant=$1 AND id=$2", [
      tenant,
      invoice,
    ]);
  const id = randomUUID();
  await q("INSERT INTO links(id,tenant,invoice,verifier) VALUES($1,$2,$3,$4)", [
    id,
    tenant,
    invoice,
    hash(capability(secret, id)),
  ]);
  return id;
}

// A successful mutation may be replayed after revocation or key rotation.
// Only return a capability if its verifier still matches the current open link.
export async function discloseLink(
  q: Query,
  secret: string,
  tenant: string,
  invoice: string,
  id: string,
) {
  const token = capability(secret, id);
  const [active] = await q(
    `SELECT l.id FROM links l JOIN orders o ON o.id=l.invoice AND o.tenant=l.tenant
 JOIN organizations t ON t.id=l.tenant
 WHERE l.tenant=$1 AND l.invoice=$2 AND l.id=$3 AND l.verifier=$4 AND l.revoked IS NULL
 AND o.state='Open' AND o.expiry>clock_timestamp() AND NOT t.frozen`,
    [tenant, invoice, id, hash(token)],
  );
  requireThat(active, 409, "link_unavailable");
  return { id, checkout: "/#checkout/" + token };
}

export async function checkoutDetails(q: Query, token: string, write: boolean) {
  const verifier = hash(token);
  if (write) {
    // All invoice mutations serialize on the organization first. Re-read the
    // capability in a fresh statement after any concurrent rotation commits.
    const [tenant] = await q(
      `SELECT t.id FROM organizations t JOIN links l ON l.tenant=t.id
 WHERE l.verifier=$1 AND l.revoked IS NULL FOR UPDATE OF t`,
      [verifier],
    );
    requireThat(tenant, 404, "checkout_unavailable");
  }
  const [row] = await q(
    `SELECT l.id,l.tenant,l.invoice,o.amount::text,o.mint,o.recipient,o.expiry,${displayState} AS state,t.frozen,
 clock_timestamp() AS "serverTime",p.created AS "submittedAt",p.simulated_at AS "completedAt"
 FROM links l JOIN orders o ON o.id=l.invoice AND o.tenant=l.tenant JOIN organizations t ON t.id=l.tenant
 LEFT JOIN payments p ON p.source=o.id AND p.tenant=o.tenant
 WHERE l.verifier=$1 AND l.revoked IS NULL AND o.expiry>clock_timestamp() AND o.state IN ('Open','Processing','Simulated')` +
      (write ? " FOR UPDATE OF o" : ""),
    [verifier],
  );
  requireThat(row, 404, "checkout_unavailable");
  return row;
}

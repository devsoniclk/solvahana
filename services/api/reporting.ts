import { requireThat } from "../../packages/core/index.js";
import type { Query } from "./database.js";

import { z } from "zod";
const atomic = z.string().regex(/^(0|[1-9][0-9]*)$/);
const receiptFields = z.object({
  id: z.uuid(),
  orderId: z.uuid(),
  kind: z.enum(["invoice", "payout"]),
  revision: z.number().int().positive(),
  reference: z.string(),
  amount: atomic,
  mint: z.literal("MOCK_USD"),
  state: z.enum(["Processing", "Simulated", "ReviewRequired"]),
  created: z.date(),
  simulated_at: z.date().nullable(),
});
const totalFields = z.object({
  simulated: atomic,
  simulatedIncoming: atomic,
  simulatedOutgoing: atomic,
  processing: atomic,
  reviewRequired: atomic,
});
// Both sides must agree. Inconsistent records must never contribute to totals.
export const complete = "o.state='Simulated' AND p.simulated_at IS NOT NULL";
export const pending =
  "o.state='Processing' AND p.id IS NOT NULL AND p.simulated_at IS NULL";
const status = `CASE WHEN ${complete} THEN 'Simulated' WHEN ${pending} THEN 'Processing'
 WHEN o.state IN ('Processing','Simulated') OR p.id IS NOT NULL THEN 'ReviewRequired'
 WHEN o.state IN ('Draft','Open','Approved') AND o.expiry<=now() THEN 'Expired'
 ELSE o.state END`;
const source =
  "FROM orders o LEFT JOIN payments p ON p.tenant=o.tenant AND p.source=o.id";

// Preserve the stored state for editable expired drafts. A mismatched payment
// always overrides it so dashboards cannot present unconfirmed completion.
export const displayState = `CASE WHEN (${status})='ReviewRequired' THEN 'ReviewRequired' ELSE o.state END`;
export function orderQuery(scopes: string[], includeOwnership = false) {
  const ownership = includeOwnership ? ',o.creator=$2 AS "isCreator"' : "";
  const payment = scopes.includes("payments:read")
    ? ',p.id AS "paymentId"'
    : "";
  const link = scopes.includes("invoices:write")
    ? `,(SELECT l.id FROM links l WHERE l.invoice=o.id AND l.tenant=o.tenant AND l.revoked IS NULL AND o.state='Open') AS "linkId"`
    : "";
  return `SELECT o.id,o.kind,o.reference,o.amount::text,o.mint,o.recipient,o.description,o.expiry,
 ${displayState} AS state,
 CASE WHEN (${displayState})='ReviewRequired' THEN
 CASE WHEN p.id IS NULL THEN 'missing_payment'
 WHEN o.state='Simulated' THEN 'missing_completion'
 WHEN p.simulated_at IS NOT NULL THEN 'unexpected_completion'
 ELSE 'unexpected_payment' END END AS "reviewReason",
 CASE WHEN ${pending} THEN p.created END AS "pendingSince",
 o.created,o.approved_at${ownership}${payment}${link} ${source} WHERE o.tenant=$1`;
}

export async function paymentRecord(q: Query, tenant: string, id: string) {
  const [row] = await q(
    `SELECT p.id,p.created,p.simulated_at,o.id AS "orderId",o.kind,o.reference,o.revision,
 o.amount::text,o.mint,${status} AS state ${source} WHERE o.tenant=$1 AND p.id=$2`,
    [tenant, id],
  );
  requireThat(row, 404, "not_found");
  return {
    ...receiptFields.parse(row),
    network: "mock",
    fee: "0",
    feeLamports: "0",
    decimals: 6,
    verified: false,
    providerId: null,
    signature: null,
    explorerUrl: null,
    notice:
      "Simulation only. No funds moved. This record is not proof of settlement.",
  };
}

export const day = z.iso.date().refine((value) => !value.startsWith("0000"));
const reportFilters = z.strictObject({
  from: day.optional(),
  through: day.optional(),
  kind: z.enum(["invoice", "payout"]).optional(),
  state: z
    .enum([
      "Draft",
      "Open",
      "Approved",
      "Expired",
      "Processing",
      "Simulated",
      "Cancelled",
      "ReviewRequired",
    ])
    .optional(),
});
function orderWindow(tenant: string, input: unknown) {
  const { from, through, kind, state } = reportFilters.parse(input);
  const args = [tenant],
    conditions = ["o.tenant=$1"],
    parts = ["mock-orders"];
  if (from || through) {
    requireThat(from && through && from <= through, 400, "invalid_date_range");
    // Exclusive upper bound includes sub-millisecond rows on the final day.
    conditions.push(
      "o.created >= $2::timestamptz AND o.created < $3::timestamptz + interval '24 hours'",
    );
    args.push(from + "T00:00:00Z", through + "T00:00:00Z");
    parts.push(from, "to", through);
  }
  if (kind) {
    conditions.push("o.kind=$" + args.push(kind));
    parts.push(kind);
  }
  if (state) {
    conditions.push("(" + status + ")=$" + args.push(state));
    parts.push(state);
  }
  return {
    where: conditions.join(" AND "),
    args,
    filename: parts.join("-") + ".csv",
  };
}
// Anchor every bucket to the same database clock, independent of session timezone.
export async function cashFlow(q: Query, tenant: string) {
  const days = await q(
    `WITH anchor AS (SELECT (now() AT TIME ZONE 'UTC')::date AS today),
     daily AS (
       SELECT (p.simulated_at AT TIME ZONE 'UTC')::date AS day,
         sum(o.amount) FILTER (WHERE o.kind='invoice') AS incoming,
         sum(o.amount) FILTER (WHERE o.kind='payout') AS outgoing
       ${source} CROSS JOIN anchor
       WHERE o.tenant=$1 AND ${complete}
         AND p.simulated_at >= ((today-29)::timestamp AT TIME ZONE 'UTC')
         AND p.simulated_at <= now()
       GROUP BY 1
     )
     SELECT to_char(today-n,'YYYY-MM-DD') AS date,
       coalesce(incoming,0)::text AS incoming, coalesce(outgoing,0)::text AS outgoing
     FROM anchor CROSS JOIN generate_series(0,29) AS days(n)
     LEFT JOIN daily ON daily.day=today-n ORDER BY n DESC`,
    [tenant],
  );
  return { mint: "MOCK_USD", days };
}

export async function volume(q: Query, tenant: string, input: unknown = {}) {
  const window = orderWindow(tenant, input);
  const [totals] = await q(
    `SELECT
 coalesce(sum(o.amount) FILTER(WHERE ${complete}),0)::text AS simulated,
 coalesce(sum(o.amount) FILTER(WHERE ${complete} AND o.kind='invoice'),0)::text AS "simulatedIncoming",
 coalesce(sum(o.amount) FILTER(WHERE ${complete} AND o.kind='payout'),0)::text AS "simulatedOutgoing",
 count(*) FILTER(WHERE ${pending})::text AS processing,
 count(*) FILTER(WHERE (${status})='ReviewRequired')::text AS "reviewRequired"
 ${source} WHERE ${window.where}`,
    window.args,
  );
  return {
    network: "mock",
    mint: "MOCK_USD",
    verifiedPrincipal: "0",
    earnedFees: "0",
    ...totalFields.parse(totals),
  };
}

export async function exportOrders(
  q: Query,
  tenant: string,
  input: unknown,
  write: (chunk: string) => Promise<void>,
) {
  const window = orderWindow(tenant, input);
  // A single cursor keeps one snapshot, including rows sharing a timestamp.
  await q(
    `DECLARE report_rows NO SCROLL CURSOR FOR
    SELECT o.id,o.kind,o.reference,o.amount::text,o.mint,${status} AS state,o.revision,
      o.created,p.id AS payment_id,p.created AS initiated,p.simulated_at
    ${source} WHERE ${window.where} ORDER BY o.created DESC,o.id DESC`,
    window.args,
  );
  const iso = (date: Date | null) => (date ? date.toISOString() : "");
  const totals = {
    rows: 0,
    incoming: 0n,
    outgoing: 0n,
    processing: 0,
    review: 0,
  };
  await write(
    "network,id,kind,reference,atomic_amount,mint,state,fee,payment_id,revision,order_created_utc,payment_created_utc,simulated_utc,fee_lamports,verified",
  );
  for (;;) {
    const batch = await q("FETCH FORWARD 500 FROM report_rows");
    if (!batch.length) break;
    const lines = [];
    for (const row of batch) {
      totals.rows++;
      if (row.state === "Simulated")
        totals[row.kind === "invoice" ? "incoming" : "outgoing"] += BigInt(
          row.amount,
        );
      else if (row.state === "Processing") totals.processing++;
      else if (row.state === "ReviewRequired") totals.review++;
      // Only validated references, enums, UUIDs, timestamps and numeric fields.
      lines.push(
        [
          "mock",
          row.id,
          row.kind,
          row.reference,
          row.amount,
          row.mint,
          row.state,
          "0",
          row.payment_id,
          row.revision,
          iso(row.created),
          iso(row.initiated),
          iso(row.simulated_at),
          "0",
          "false",
        ].join(","),
      );
    }
    await write("\r\n" + lines.join("\r\n"));
    if (batch.length < 500) break;
  }
  await q("CLOSE report_rows");
  return {
    filename: window.filename,
    summary: {
      ...totals,
      incoming: String(totals.incoming),
      outgoing: String(totals.outgoing),
    },
  };
}

import { z } from "zod";
import type { Query } from "./database.js";
import { requireThat } from "../../packages/core/index.js";

const filters = z.strictObject({
  before: z
    .string()
    .regex(/^[1-9][0-9]{0,9}$/)
    .transform(Number)
    .pipe(z.number().max(2147483647))
    .optional(),
  limit: z
    .string()
    .regex(/^(?:[1-9]|[1-4][0-9]|50)$/)
    .transform(Number)
    .optional(),
});

export async function revisionPage(
  q: Query,
  tenant: string,
  id: string,
  input: unknown,
) {
  const { before, limit = 10 } = filters.parse(input);
  const [order] = await q(
    "SELECT revision FROM orders WHERE tenant=$1 AND id=$2 AND kind='payout'",
    [tenant, id],
  );
  requireThat(order, 404, "not_found");
  // Pin the upper bound to the observed revision. Later edits cannot shift older pages.
  const ceiling =
    before === undefined
      ? order.revision
      : Math.min(order.revision, before - 1);
  const rows = await q(
    `SELECT r.revision,r.recorded,a.recorded AS "approvedAt",
 r.terms->>'reference' AS reference,r.terms->>'amount' AS amount,r.terms->>'mint' AS mint,
 r.terms->>'recipient' AS recipient,r.terms->>'description' AS description,
 (r.terms->>'expiry')::timestamptz AS expiry
 FROM payout_revisions r LEFT JOIN payout_approvals a
 ON a.tenant=r.tenant AND a.payout=r.payout AND a.revision=r.revision
 WHERE r.tenant=$1 AND r.payout=$2 AND r.revision<=$3 ORDER BY r.revision DESC LIMIT $4`,
    [tenant, id, ceiling, limit + 1],
  );
  return {
    currentRevision: order.revision,
    revisions: rows.slice(0, limit),
    next: rows.length > limit ? rows[limit - 1]!.revision : null,
  };
}

import { z } from "zod";
import { requireThat, uuid } from "../../packages/core/index.js";
import type { Query } from "./database.js";

const filters = z.strictObject({
  orderId: uuid.optional(),
  before: z
    .string()
    .regex(/^[1-9][0-9]{0,18}$/)
    .refine((s) => s.length < 19 || s <= "9223372036854775807")
    .optional(),
  limit: z
    .string()
    .regex(/^(?:[1-9][0-9]?|100)$/)
    .transform(Number)
    .optional(),
  correlationId: uuid.optional(),
});

export async function auditPage(q: Query, tenant: string, input: unknown) {
  const { orderId, before, limit = 100, correlationId } = filters.parse(input);
  const params: unknown[] = [tenant];
  const where = ["a.tenant=$1"];
  if (orderId) {
    const [order] = await q("SELECT id FROM orders WHERE tenant=$1 AND id=$2", [
      tenant,
      orderId,
    ]);
    requireThat(order, 404, "not_found");
    params.push(orderId);
    // Use the immutable subject relationships for pre-migration events as well.
    where.push(`a.subject IN (SELECT $2::uuid UNION ALL
   SELECT id FROM links WHERE tenant=$1 AND invoice=$2 UNION ALL
   SELECT id FROM payments WHERE tenant=$1 AND source=$2)`);
  }
  if (before) where.push("a.id<$" + params.push(before) + "::bigint");
  if (correlationId)
    where.push("a.correlation_id=$" + params.push(correlationId));
  const rows = await q(
    `SELECT a.id::text AS id,a.event,a.subject,a.actor,a.recorded,
 a.correlation_id AS "correlationId",a.credential_generation AS "credentialGeneration",
 a.revision,a.order_state AS state,a.frozen,o.id AS "orderId",o.reference,o.kind
 FROM audit a
 LEFT JOIN links l ON l.tenant=a.tenant AND l.id=a.subject
 LEFT JOIN payments p ON p.tenant=a.tenant AND p.id=a.subject
 LEFT JOIN orders o ON o.tenant=a.tenant AND o.id=coalesce(l.invoice,p.source,a.subject)
 WHERE ${where.join(" AND ")} ORDER BY a.id DESC LIMIT $${params.push(limit + 1)}`,
    params,
  );
  const next =
    rows.length > limit ? (rows[limit - 1]!.id as string) : undefined;
  return { rows: rows.slice(0, limit), next };
}

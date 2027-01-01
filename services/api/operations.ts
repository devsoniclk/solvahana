import { z } from "zod";
import { order, uuid, requireThat } from "../../packages/core/index.js";
import type { Query } from "./database.js";
import {
  orderQuery,
  pending,
  displayState,
  complete,
  day,
} from "./reporting.js";

const delayed = (position: number) =>
  `(${pending}) AND p.created<=now()-$${position}::integer*interval '1 second'`;
const filter = z.strictObject({
  reference: order.shape.reference.optional(),
  queue: z.enum(["pending", "delayed", "review"]).optional(),
  completedOn: day.optional(),
  before: uuid.optional(),
  limit: z
    .string()
    .regex(/^(?:[1-9][0-9]?|100)$/)
    .transform(Number)
    .optional(),
});

export async function orderPage(
  q: Query,
  actor: { tenant: string; scopes: string[]; id: string },
  input: unknown,
  delaySeconds: number,
) {
  const {
    queue,
    reference,
    completedOn,
    before,
    limit = 100,
  } = filter.parse(input);
  requireThat(!(queue && completedOn), 400, "incompatible_filters");
  const args: unknown[] = [actor.tenant];
  const ownership = actor.scopes.includes("payouts:write");
  if (ownership) args.push(actor.id);
  let sql = orderQuery(actor.scopes, ownership);
  if (reference) sql += " AND o.reference=$" + args.push(reference);
  if (completedOn) {
    const start = "$" + args.push(completedOn + "T00:00:00Z") + "::timestamptz";
    sql += ` AND ${complete} AND p.simulated_at <= now()
      AND p.simulated_at >= ${start} AND p.simulated_at < ${start} + interval '24 hours'`;
  }
  if (queue === "pending") sql += " AND (" + pending + ")";
  if (queue === "delayed")
    sql += " AND (" + delayed(args.push(delaySeconds)) + ")";
  if (queue === "review") sql += " AND (" + displayState + ")='ReviewRequired'";
  if (before) {
    const [cursor] = await q(
      "SELECT id FROM orders WHERE tenant=$1 AND id=$2",
      [actor.tenant, before],
    );
    requireThat(cursor, 404, "not_found");
    // Keep timestamp precision in PostgreSQL, even when a cursor leaves the queue.
    sql += ` AND (o.created,o.id)<(SELECT created,id FROM orders WHERE tenant=$1 AND id=$${args.push(before)})`;
  }
  const rows = await q(
    sql + " ORDER BY o.created DESC,o.id DESC LIMIT $" + args.push(limit + 1),
    args,
  );
  return {
    orders: rows.slice(0, limit),
    next: rows.length > limit ? rows[limit - 1]!.id : null,
  };
}

export async function queueStatus(
  q: Query,
  tenant: string,
  delaySeconds: number,
) {
  const [row] = await q(
    `SELECT count(*)::text AS pending,
 count(*) FILTER(WHERE ${delayed(2)})::text AS delayed,
 min(p.created) AS "oldestPendingAt"
 FROM orders o JOIN payments p ON p.source=o.id AND p.tenant=o.tenant
 WHERE o.tenant=$1 AND ${pending}`,
    [tenant, delaySeconds],
  );
  return { ...row, delaySeconds };
}

import { z } from "zod";
import { requireThat, uuid } from "../../packages/core/index.js";
import type { Database, Query } from "./database.js";
import { agentBudget } from "./agent.js";

const integer = (max: number) =>
  z
    .string()
    .regex(/^(0|[1-9][0-9]{0,9})$/)
    .transform(Number)
    .pipe(z.number().int().max(max));
const args = z.union([
  z.tuple([z.literal("budget"), uuid]),
  z.tuple([
    z.literal("set-budget"),
    uuid,
    integer(2147483646),
    integer(10000000),
    integer(50000000),
    integer(100),
  ]),
]);

export async function policyCommand(db: Database, input: string[]) {
  const parsed = args.safeParse(input);
  requireThat(parsed.success, 400, "invalid_budget_arguments");
  const command = parsed.data;
  const tenant = command[1];
  return db.tx(async (q) => {
    // Serialize with proposal admission. Read the version after acquiring the lock.
    const [org] = await q(
      "SELECT id FROM organizations WHERE id=$1 FOR UPDATE",
      [tenant],
    );
    requireThat(org, 404, "unknown_workspace");
    if (command[0] === "set-budget") {
      const [, , expected, single, daily, count] = command;
      requireThat(single > 0 && single <= daily, 400, "invalid_budget_limits");
      const [current] = await q(
        "SELECT version FROM current_agent_policy WHERE tenant=$1",
        [tenant],
      );
      requireThat(current?.version === expected, 409, "stale_budget_version");
      await q(
        "INSERT INTO agent_policies(tenant,version,single_cap,daily_cap,request_cap) VALUES($1,$2,$3,$4,$5)",
        [tenant, expected + 1, single, daily, count],
      );
      await q(
        "INSERT INTO audit(tenant,subject,event) VALUES($1,$1,'agent.budget_changed')",
        [tenant],
      );
    }
    const history = await q(
      `SELECT version,single_cap::text AS "singleLimit",daily_cap::text AS "dailyLimit",request_cap AS "requestLimit",recorded
 FROM agent_policies WHERE tenant=$1 ORDER BY version DESC LIMIT 20`,
      [tenant],
    );
    return { tenant, effective: await agentBudget(q, tenant), history };
  });
}

const historyQuery = z.strictObject({
  before: integer(2147483647).pipe(z.number().positive()).optional(),
  limit: integer(50).pipe(z.number().positive()).default(10),
});

export async function policyHistory(q: Query, tenant: string, input: unknown) {
  const { before, limit } = historyQuery.parse(input);
  // Read one extra version so changes at the boundary need no second query.
  const rows = await q(
    `SELECT version,single_cap::text AS "singleLimit",
    daily_cap::text AS "dailyLimit",request_cap AS "requestLimit",recorded
    FROM agent_policies WHERE tenant=$1 AND ($2::integer IS NULL OR version<$2)
    ORDER BY version DESC LIMIT $3`,
    [tenant, before ?? null, limit + 1],
  );
  // The original sandbox policy predates recorded changes.
  if (rows.length <= limit)
    rows.push({
      version: 0,
      singleLimit: "10000000",
      dailyLimit: "50000000",
      requestLimit: 100,
      recorded: null,
    });
  const versions = rows.slice(0, limit).map((row, i) => {
    const prior = rows[i + 1];
    const previous = prior
      ? {
          singleLimit: prior.singleLimit,
          dailyLimit: prior.dailyLimit,
          requestLimit: prior.requestLimit,
        }
      : null;
    return { ...row, previous };
  });
  return {
    versions,
    next: rows.length > limit ? rows[limit - 1]!.version : null,
  };
}

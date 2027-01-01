import { requireThat } from "../../packages/core/index.js";
import type { Query } from "./database.js";
import { displayState } from "./reporting.js";

// Every successful draft consumes budget, including those later rejected or
// created by a credential that has since been revoked.
export async function agentBudget(q: Query, tenant: string) {
  const [row] = await q(
    `SELECT org.frozen,policy.version,policy.request_cap,
    least(org.single_limit,policy.single_cap)::text AS single,
    least(org.daily_limit,policy.daily_cap)::text AS daily,
    usage.total::text AS used, usage.requests::int AS requests,
    usage.oldest + interval '24 hours' AS release
    FROM organizations org JOIN current_agent_policy policy ON policy.tenant=org.id CROSS JOIN LATERAL (
      SELECT coalesce(sum(o.amount),0) AS total,count(*) AS requests,min(o.created) AS oldest
      FROM orders o JOIN credentials c ON c.tenant=o.tenant AND c.id=o.creator
      WHERE o.tenant=org.id AND o.kind='payout' AND 'agent:propose'=ANY(c.scopes)
        AND o.created > now()-interval '24 hours'
    ) usage WHERE org.id=$1`,
    [tenant],
  );
  requireThat(row, 404, "unknown_workspace");
  const remaining = BigInt(row.daily) - BigInt(row.used);
  const requestsLeft = Math.max(0, row.request_cap - row.requests);
  const available = remaining > 0n ? remaining : 0n;
  return {
    policyVersion: row.version,
    requestLimit: row.request_cap,
    frozen: Boolean(row.frozen),
    singleLimit: String(row.single),
    dailyLimit: String(row.daily),
    remaining: available.toString(),
    requestsLeft,
    maxProposal:
      row.frozen || !requestsLeft
        ? "0"
        : available < BigInt(row.single)
          ? available.toString()
          : String(row.single),
    nextReleaseAt: row.release ?? null,
  };
}

// Recheck under the workspace lock even when the caller has a recent snapshot.
export async function checkAgentBudget(
  q: Query,
  tenant: string,
  amount: string,
) {
  const budget = await agentBudget(q, tenant);
  requireThat(
    BigInt(amount) <= BigInt(budget.singleLimit),
    403,
    "agent_limit_exceeded",
  );
  requireThat(
    BigInt(amount) <= BigInt(budget.maxProposal),
    403,
    "agent_budget_exceeded",
  );
}

export async function agentStatus(
  q: Query,
  tenant: string,
  creator: string,
  id: string,
) {
  const [row] = await q(
    `SELECT o.id,o.reference,o.amount::text,o.mint,o.recipient,o.expiry,
    o.revision,${displayState} AS state, o.expiry<=clock_timestamp() AS expired
    FROM orders o LEFT JOIN payments p ON p.tenant=o.tenant AND p.source=o.id
    WHERE o.tenant=$1 AND o.creator=$2 AND o.id=$3 AND o.kind='payout'`,
    [tenant, creator, id],
  );
  requireThat(row, 404, "not_found");
  return row;
}

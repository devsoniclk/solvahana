import { createHash } from "node:crypto";
import type { Query } from "./database.js";

// Fixed identifiers and primary-key order keep scans deterministic. Hash the
// database's text representation to retain numeric and timestamp precision.
// Raw rows (including key verifiers) never enter the operator-facing report.
const tables = [
  ["migrations", "version"],
  ["organizations", "id"],
  ["credentials", "id"],
  ["orders", "id"],
  ["links", "id"],
  ["payments", "id"],
  ["mutations", "actor,key"],
  ["payout_revisions", "tenant,payout,revision"],
  ["payout_approvals", "tenant,payout,revision"],
  ["agent_policies", "tenant,version"],
  ["audit", "id"],
] as const;

export async function restoredState(q: Query, checkoutSecret: string) {
  const digest = createHash("sha256");
  digest.update(JSON.stringify(["restore-v2", checkoutSecret]) + "\n");
  await q("SET LOCAL TIME ZONE 'UTC'");
  for (const [table, order] of tables) {
    digest.update(table + "\n");
    await q(
      `DECLARE restore_rows NO SCROLL CURSOR FOR SELECT row_to_json(r)::text AS record FROM ${table} r ORDER BY ${order}`,
    );
    try {
      for (;;) {
        const rows = await q("FETCH FORWARD 250 FROM restore_rows");
        for (const row of rows) digest.update(row.record + "\n");
        if (rows.length < 250) break;
      }
    } finally {
      await q("CLOSE restore_rows");
    }
  }
  return digest.digest("hex");
}

export async function restoreControls(q: Query, tenant: string) {
  const [controls] = await q(
    `SELECT o.name,o.frozen,o.single_limit::text AS "singleLimit",o.daily_limit::text AS "dailyLimit",
    p.version AS "policyVersion",p.single_cap::text AS "agentSingleLimit",p.daily_cap::text AS "agentDailyLimit",
    p.request_cap AS "agentRequestLimit",
    (SELECT count(*)::text FROM links WHERE tenant=o.id AND revoked IS NULL) AS "unrevokedLinks",
    (SELECT count(*)::text FROM orders WHERE tenant=o.id AND kind='payout' AND state='Approved') AS "approvedPayouts"
    FROM organizations o JOIN current_agent_policy p ON p.tenant=o.id WHERE o.id=$1`,
    [tenant],
  );
  const credentials = await q(
    `SELECT id,generation,scopes,expires,revoked FROM credentials WHERE tenant=$1 ORDER BY id`,
    [tenant],
  );
  if (!controls) throw Error("Missing workspace controls");
  return {
    name: controls.name,
    frozen: controls.frozen,
    singleLimit: controls.singleLimit,
    dailyLimit: controls.dailyLimit,
    policyVersion: controls.policyVersion,
    agentSingleLimit: controls.agentSingleLimit,
    agentDailyLimit: controls.agentDailyLimit,
    agentRequestLimit: controls.agentRequestLimit,
    unrevokedLinks: controls.unrevokedLinks,
    approvedPayouts: controls.approvedPayouts,
    credentials,
  };
}

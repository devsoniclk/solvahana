import { policyCommand } from "../services/api/agent-policy.js";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import type { TestContext } from "node:test";
import { secret } from "../packages/core/index.js";
import { api } from "../services/api/api.js";
import { database, migrate, provision } from "../services/api/database.js";
import { issueCredential } from "../services/api/credentials.js";
import { simulate } from "../services/worker/index.js";

export async function agentProposals(t: TestContext) {
  const db = await database(process.env.TEST_DATABASE_URL);
  t.after(() => db.close());
  await migrate(db);
  const keys = await provision(db, "Agent proposals");
  assert.equal(keys.agent, undefined);
  const app = await api(db, secret());
  t.after(() => app.close());
  const send = (
    url: string,
    key: string | undefined,
    payload?: object,
    idem: string = randomUUID(),
  ) =>
    app.inject({
      url,
      method: payload ? "POST" : "GET",
      headers: { authorization: "Bearer " + key, "idempotency-key": idem },
      payload,
    });
  async function call(
    url: string,
    key: string | undefined,
    payload?: object,
    status = 200,
    idem?: string,
  ) {
    const res = await send(url, key, payload, idem);
    assert.equal(res.statusCode, status, url + " " + res.body);
    return res.json();
  }
  const { tenant } = await call("/v1/access", keys.operator);
  const issue = async () =>
    (await db.tx((q) => issueCredential(q, tenant, "agent"))).key;
  const agent = await issue(),
    peer = await issue();
  const policies = "/v1/reports/agent-policies";
  await call(policies, agent, undefined, 403);
  const baseline = await call(policies, keys.auditor);
  assert.equal(baseline.next, null);
  assert.deepEqual(baseline.versions, [
    {
      version: 0,
      recorded: null,
      singleLimit: "10000000",
      dailyLimit: "50000000",
      requestLimit: 100,
      previous: null,
    },
  ]);
  for (const invalid of [
    "before=0",
    "limit=51",
    "limit=1&limit=2",
    "tenant=other",
    "before=2147483648",
  ])
    await call(policies + "?" + invalid, keys.auditor, undefined, 400);
  const budget = () => call("/v1/agent/budget", agent);
  assert.deepEqual(await budget(), {
    frozen: false,
    singleLimit: "10000000",
    dailyLimit: "50000000",
    remaining: "50000000",
    policyVersion: 0,
    requestLimit: 100,
    requestsLeft: 100,
    maxProposal: "10000000",
    nextReleaseAt: null,
  });
  await call("/v1/agent/budget", keys.operator, undefined, 403);
  const root = "/v1/agent/payouts";
  const draft = (reference: string, amount = "10000000") => ({
    reference,
    amount,
    mint: "MOCK_USD",
    recipient: "mock-merchant",
    expiry: new Date(Date.now() + 360000).toISOString(),
  });
  const terms = draft("proposal");
  await call(root, keys.operator, terms, 403);
  await call(root, agent, draft("big", "10000001"), 403);
  await call(root, agent, { ...terms, recipient: "unknown" }, 400);
  await call("/v1/organization/freeze", keys.approver, { frozen: true });
  assert.equal((await budget()).maxProposal, "0");
  assert.equal((await budget()).remaining, "50000000");
  await call(root, agent, terms, 403);
  await call("/v1/organization/freeze", keys.approver, { frozen: false });
  const { id } = await call(root, agent, terms, 200, "proposal-001");
  assert.equal((await call(root, agent, terms, 200, "proposal-001")).id, id);
  const own = root + "/" + id,
    path = "/v1/payouts/" + id;
  await call(own, peer, undefined, 404);
  const initial = await call(own, agent);
  assert.equal(initial.state, "Draft");
  assert.equal(initial.reviewHash, undefined);
  const review = await call(path, keys.approver);
  assert.equal(review.agentProposed, true);
  const approval = { reviewHash: review.reviewHash };
  for (const url of [
    path,
    path + "/revisions",
    "/v1/reports/audit",
    "/v1/access",
  ])
    await call(url, agent, undefined, 403);
  for (const url of [
    "/v1/payouts",
    "/v1/invoices",
    "/v1/organization/freeze",
    ...["approve", "prepare", "revise", "withdraw", "reject"].map(
      (action) => path + "/" + action,
    ),
  ])
    await call(url, agent, approval, 403);
  await call(path + "/approve", keys.approver, approval);
  await simulate(db);
  assert.equal((await call(own, agent)).state, "Approved");
  await call(path + "/prepare", agent, approval, 403);
  await call(path + "/prepare", keys.operator, approval);
  await simulate(db);
  assert.equal((await call(own, agent)).state, "Simulated");
  for (let n = 0; n < 3; n++) await call(root, peer, draft("more" + n));
  const race = await Promise.all([
    send(root, agent, draft("lastA")),
    send(root, peer, draft("lastB")),
  ]);
  assert.deepEqual(race.map((r) => r.statusCode).sort(), [200, 403]);
  await call(root, await issue(), draft("extra", "1"), 403);
  const exhausted = await budget();
  assert.equal(exhausted.remaining, "0");
  assert.equal(exhausted.requestsLeft, 95);
  assert.ok(Date.parse(exhausted.nextReleaseAt) > Date.now());
  assert.deepEqual(
    (await call("/v1/reports/operations", keys.auditor)).agentBudget,
    exhausted,
  );
  await db.tx((q) =>
    q("UPDATE organizations SET daily_limit=1 WHERE id=$1", [tenant]),
  );
  assert.equal((await budget()).remaining, "0");

  const set = (version: string, single: string, daily: string, count: string) =>
    policyCommand(db, ["set-budget", tenant, version, single, daily, count]);
  await assert.rejects(set("0", "2", "1", "3"), {
    code: "invalid_budget_limits",
  });
  await assert.rejects(set("0", "1", "2", "101"), {
    code: "invalid_budget_arguments",
  });
  const racePolicies = await Promise.allSettled([
    set("0", "1", "2", "0"),
    set("0", "1", "2", "0"),
  ]);
  assert.equal(racePolicies.filter((r) => r.status === "fulfilled").length, 1);
  await assert.rejects(set("0", "1", "2", "0"), {
    code: "stale_budget_version",
  });
  const snapshotPolicy = await policyCommand(db, ["budget", tenant]);
  assert.equal(snapshotPolicy.history.length, 1);
  assert.equal(snapshotPolicy.effective.dailyLimit, "1");
  assert.equal(snapshotPolicy.effective.policyVersion, 1);
  await assert.rejects(
    db.tx((q) => q("DELETE FROM agent_policies WHERE tenant=$1", [tenant])),
    /append only/,
  );
  const audit = await db.tx((q) =>
    q("SELECT id FROM audit WHERE tenant=$1 AND event='agent.budget_changed'", [
      tenant,
    ]),
  );
  assert.equal(audit.length, 1);
  const other = await provision(db, "Count limit");
  const workspace = (await call("/v1/access", other.operator)).tenant;
  const separate = await db.tx((q) => issueCredential(q, workspace, "agent"));
  await db.tx((q) =>
    q(
      `INSERT INTO orders(id,tenant,creator,kind,reference,mint,amount,recipient,description,expiry,created)
    SELECT gen_random_uuid(),$1,$2,'payout','count-'||n,'MOCK_USD',1,'mock-merchant','',now()+interval '1 hour',
      now()-CASE WHEN n=0 THEN interval '25 hours' ELSE interval '23 hours' END
    FROM generate_series(0,99) n`,
      [workspace, separate.id],
    ),
  );
  const snapshot = () => call("/v1/agent/budget", separate.key);
  assert.equal((await snapshot()).requestsLeft, 1);
  assert.equal((await snapshot()).remaining, "49999901");
  const update = (version: string, count: string) =>
    policyCommand(db, ["set-budget", workspace, version, "5", "120", count]);
  const paused = await update("0", "0");
  assert.equal(paused.effective.requestLimit, 0);
  assert.equal(paused.effective.remaining, "21");
  assert.equal(paused.effective.maxProposal, "0");
  await call(root, separate.key, draft("paused", "1"), 403);
  assert.equal((await update("1", "100")).history.length, 2);
  assert.equal((await snapshot()).maxProposal, "5");
  await call(root, separate.key, draft("over-single", "6"), 403);
  await call(root, separate.key, draft("hundred", "1"));
  const full = await snapshot();
  assert.equal(full.requestsLeft, 0);
  assert.equal(full.maxProposal, "0");
  assert.equal(full.remaining, "20");
  await call(root, separate.key, draft("overflow", "1"), 403);

  assert.equal((await snapshot()).requestsLeft, 0);
  assert.equal((await budget()).policyVersion, 1);
  const page = await call(policies + "?limit=1", other.auditor);
  assert.equal(page.next, 2);
  assert.equal(page.versions[0].previous.requestLimit, 0);
  assert.equal(page.versions[0].requestLimit, 100);
  await update("2", "10");
  const tail = await call(policies + "?before=" + page.next, other.operator);
  assert.deepEqual(
    tail.versions.map((v: any) => v.version),
    [1, 0],
  );
  assert.equal(tail.next, null);
  assert.equal(tail.versions[0].previous.dailyLimit, "50000000");
  const isolated = await call(policies, keys.approver);
  assert.deepEqual(
    isolated.versions.map((v: any) => v.version),
    [1, 0],
  );
  assert.equal(isolated.versions[0].dailyLimit, "2");
}

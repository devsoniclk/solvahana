import { agentProposals } from "../agent.js";
import { approvalExpiry } from "../approval-expiry.js";
import { revisionHistory } from "../revisions.js";
import { payoutStop } from "../payout-stop.js";
import { largeExport } from "../export.js";
import { operations } from "../operations.js";
import { auditHistory } from "../audit-history.js";
import { credentialLifecycle } from "../credential-lifecycle.js";
import test from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { api } from "../../services/api/api.js";
import { database, migrate, provision } from "../../services/api/database.js";
import { simulate } from "../../services/worker/index.js";
import { secret, hash } from "../../packages/core/index.js";
test("tenant and payment boundaries", async (t) => {
  const db = await database(process.env.TEST_DATABASE_URL);
  t.after(() => db.close());
  await migrate(db);
  await migrate(db);
  const a = await provision(db, "A"),
    b = await provision(db, "B");
  const app = await api(db, secret());
  t.after(() => app.close());
  const call = async (
    url: string,
    key?: string,
    payload?: object,
    status = 200,
    idem: string = randomUUID(),
  ) => {
    const response = await app.inject({
      url,
      method: payload ? "POST" : "GET",
      headers: { authorization: "Bearer " + key, "idempotency-key": idem },
      payload,
    });
    assert.equal(response.statusCode, status, url + " " + response.body);
    return response.json();
  };
  const data = {
    reference: "INV-1",
    amount: "9007199254740993",
    mint: "MOCK_USD",
    recipient: "mock-merchant",
    expiry: new Date(Date.now() + 360000).toISOString(),
  };
  const root = "/v1/invoices";
  await call(root, undefined, data, 401);
  await call(root, a.auditor, data, 403);
  for (const amount of ["0", "01", "1.2", "-1", "18446744073709551616", 1])
    await call(root, a.operator, { ...data, amount }, 400);
  await call(root, a.operator, { ...data, mint: "SOL" }, 400);
  const pair = await Promise.all(
    [1, 2].map(() => call(root, a.operator, data, 200, "same-key")),
  );
  assert.equal(pair[0].id, pair[1].id);
  const lookup = "/v1/mutations/status";
  assert.deepEqual(await call(lookup, a.operator, undefined, 200, "same-key"), {
    state: "Committed",
    id: pair[0].id,
  });
  for (const key of [a.auditor, b.operator])
    assert.deepEqual(await call(lookup, key, undefined, 200, "same-key"), {
      state: "Unknown",
    });
  await call(lookup, a.operator, undefined, 400, "short");
  await call(lookup, undefined, undefined, 401, "same-key");
  await call(root, a.operator, { ...data, amount: "3" }, 409, "same-key");
  await call(root, a.operator, data, 409);
  const path = root + "/" + pair[0].id;
  await call(path, b.operator, undefined, 404);
  assert.equal((await call(path, a.operator)).amount, data.amount);
  const link = async (path: string) =>
    "/checkout/" +
    (await call(path + "/payment-requests", a.operator, {})).checkout
      .split("/")
      .pop();
  const issued = await call(
    path + "/payment-requests",
    a.operator,
    {},
    200,
    "issue-link-1",
  );
  assert.deepEqual(
    await call(lookup, a.operator, undefined, 200, "issue-link-1"),
    { state: "Committed", id: issued.id },
  );
  const checkout = "/checkout/" + issued.checkout.split("/").pop();
  const quote = await call(checkout);
  assert.equal(quote.total, data.amount);
  assert.equal(quote.completedAt, null);
  assert.equal(quote.submittedAt, null);
  assert.equal(quote.delaySeconds, 30);
  assert.ok(Date.parse(quote.serverTime) < Date.parse(quote.expiry));
  for (const field of [
    "invoice",
    "id",
    "tenant",
    "reference",
    "description",
    "paymentId",
    "verifier",
  ])
    assert.equal(quote[field], undefined);
  const freeze = (frozen: boolean) =>
    call("/v1/organization/freeze", a.approver, { frozen });
  await freeze(true);
  const pay = checkout + "/payments";
  await call(pay, undefined, { simulate: true }, 409);
  await freeze(false);
  const payment = await call(
    pay,
    undefined,
    { simulate: true },
    200,
    "pay-once",
  );
  assert.equal(
    payment.id,
    (await call(pay, undefined, { simulate: true }, 200, "pay-once")).id,
  );
  await call(pay, undefined, { simulate: true }, 409);
  const progress = await call(checkout);
  assert.equal(progress.state, "Processing");
  assert.ok(
    Date.parse(progress.submittedAt) <= Date.parse(progress.serverTime),
  );
  assert.equal(progress.completedAt, null);
  await call(path + "/cancel", a.operator, {}, 409);
  await call("/v1/payments/" + payment.id, b.operator, undefined, 404);
  await freeze(true);
  assert.equal(await simulate(db), 1);
  assert.equal(await simulate(db), 0);
  await freeze(false);
  const finished = await call(checkout);
  assert.equal(finished.state, "Simulated");
  assert.equal(finished.submittedAt, progress.submittedAt);
  assert.ok(
    Date.parse(finished.completedAt) >= Date.parse(progress.submittedAt),
  );
  assert.equal((await call(path, a.operator)).state, "Simulated");
  assert.equal(
    (await call("/v1/reports/volume", a.auditor)).verifiedPrincipal,
    "0",
  );
  for (const reason of ["cancel", "expire"]) {
    const { id } = await call(root, a.operator, { ...data, reference: reason });
    const url = await link(root + "/" + id);
    if (reason === "cancel")
      await call(root + "/" + id + "/cancel", a.operator, {});
    else
      await db.tx((q) =>
        q("UPDATE orders SET expiry=now()-interval '1 minute' WHERE id=$1", [
          id,
        ]),
      );
    await call(url, undefined, undefined, 404);
    await call(url + "/payments", undefined, { simulate: true }, 404);
  }
  const payout =
    "/v1/payouts/" +
    (await call("/v1/payouts", a.operator, { ...data, amount: "100" })).id;
  const review = async (path: string) => ({
    reviewHash: (await call(path, a.approver)).reviewHash,
  });
  const first = await review(payout);
  await call(payout + "/prepare", a.operator, first, 409);
  await call(payout + "/approve", a.operator, first, 403);
  await call(payout + "/approve", b.approver, first, 404);
  await call(payout + "/approve", a.approver, {}, 400);
  await call(payout + "/approve", a.approver, first, 200, "initial-approval");
  await call(payout + "/approve", a.approver, first, 200, "initial-approval");
  const pid = payout.split("/").pop();
  await assert.rejects(
    db.tx((q) => q("UPDATE orders SET amount=200 WHERE id=$1", [pid])),
  );
  await call(payout + "/revise", a.operator, {
    ...first,
    terms: { ...data, amount: "200" },
  });
  const revised = await review(payout);
  assert.notEqual(first.reviewHash, revised.reviewHash);
  assert.equal((await call(payout, a.operator)).revision, 2);
  await call(payout + "/approve", a.approver, first, 409);
  await call(payout + "/prepare", a.operator, first, 409);
  await call(payout + "/prepare", a.operator, revised, 409);
  await call(payout + "/approve", a.approver, revised);
  const policy = async (limit: string) =>
    db.tx((q) =>
      q(
        "UPDATE organizations SET daily_limit=$1 WHERE id=(SELECT tenant FROM orders WHERE id=$2)",
        [limit, pid],
      ),
    );
  await policy("205");
  await call(payout + "/prepare", a.operator, await review(payout), 409);
  await policy("5000000000");
  await freeze(true);
  await call(payout + "/prepare", a.operator, revised, 403);
  await freeze(false);
  await call(payout + "/prepare", a.operator, revised);
  await call(
    payout + "/revise",
    a.operator,
    { ...revised, terms: { ...data, amount: "300" } },
    409,
  );
  const approvals = await db.tx((q) =>
    q(
      "SELECT revision FROM payout_approvals WHERE payout=$1 ORDER BY revision",
      [pid],
    ),
  );
  assert.deepEqual(
    approvals.map((row) => row.revision),
    [1, 2],
  );
  await policy("300");
  const competing = await Promise.all(
    ["A", "B"].map(async (reference) => {
      const path =
        "/v1/payouts/" +
        (
          await call("/v1/payouts", a.operator, {
            ...data,
            reference,
            amount: "100",
          })
        ).id;
      return { path, body: await review(path) };
    }),
  );
  const attempts = await Promise.all(
    competing.map(({ path, body }) =>
      app.inject({
        method: "POST",
        url: path + "/approve",
        headers: {
          authorization: "Bearer " + a.approver,
          "idempotency-key": randomUUID(),
        },
        payload: body,
      }),
    ),
  );
  assert.deepEqual(attempts.map((x) => x.statusCode).sort(), [200, 403]);
  const approved = competing[attempts.findIndex((x) => x.statusCode === 200)]!;
  const rejected = competing[attempts.findIndex((x) => x.statusCode === 403)]!;
  await db.tx((q) =>
    q("UPDATE credentials SET revoked=now() WHERE verifier=$1", [
      hash(a.approver!),
    ]),
  );
  await call(approved.path + "/prepare", a.operator, approved.body, 409);
  await db.tx((q) =>
    q("UPDATE credentials SET revoked=NULL WHERE verifier=$1", [
      hash(a.approver!),
    ]),
  );
  await call(approved.path + "/revise", a.operator, {
    ...approved.body,
    terms: {
      ...data,
      amount: "100",
      reference: (await call(approved.path, a.operator)).reference,
    },
  });
  await call(rejected.path + "/approve", a.approver, rejected.body);
  await policy("5000000000");
  const large = await call("/v1/payouts", a.operator, {
    ...data,
    reference: "large",
  });
  await call(
    "/v1/payouts/" + large.id + "/approve",
    a.approver,
    await review("/v1/payouts/" + large.id),
    403,
  );
  await assert.rejects(db.tx((q) => q("DELETE FROM audit")));
  await db.tx((q) =>
    q("UPDATE credentials SET revoked=now() WHERE verifier=$1", [
      hash(a.operator!),
    ]),
  );
  await call(path, a.operator, undefined, 401);
});

test("checkout recovery, rotation and revocation preserve one usable capability", async (t) => {
  const db = await database(process.env.TEST_DATABASE_URL);
  t.after(() => db.close());
  await migrate(db);
  const a = await provision(db, "Link owner"),
    b = await provision(db, "Other organization");
  const app = await api(db, secret());
  t.after(() => app.close());
  function send(
    url: string,
    token?: string,
    payload?: object,
    idem: string = randomUUID(),
  ) {
    return app.inject({
      url,
      method: payload ? "POST" : "GET",
      headers: {
        "idempotency-key": idem,
        ...(token ? { authorization: "Bearer " + token } : {}),
      },
      payload,
    });
  }
  async function post(
    url: string,
    key?: string,
    expected = 200,
    idem?: string,
  ) {
    const res = await send(url, key, {}, idem);
    assert.equal(res.statusCode, expected, res.json().code);
    return res.json();
  }
  async function draft() {
    const r = await send("/v1/invoices", a.operator, {
      reference: randomUUID(),
      mint: "MOCK_USD",
      amount: "100",
      recipient: "mock-merchant",
      expiry: new Date(Date.now() + 600000).toISOString(),
    });
    assert.equal(r.statusCode, 200);
    return "/v1/invoices/" + r.json().id;
  }
  const invoice = await draft();
  const base = invoice + "/payment-requests";
  const initial = await post(base, a.operator, 200, "issue-key");
  const prefix = base + "/" + initial.id;
  const original = initial.checkout.slice(2);
  assert.equal((await send(invoice, a.operator)).json().linkId, initial.id);
  const report = (await send("/v1/reports/orders", a.operator)).json();
  assert.equal(report.orders[0].linkId, initial.id);
  const find = "/v1/reports/orders?reference=" + report.orders[0].reference;
  assert.equal(
    (await send(find, a.operator)).json().orders[0].linkId,
    initial.id,
  );
  assert.deepEqual((await send(find, b.operator)).json().orders, []);
  assert.equal(
    (await send(find + "&reference=abc", a.operator)).statusCode,
    400,
  );
  assert.equal(
    (await send("/v1/reports/orders?reference=%25", a.operator)).statusCode,
    400,
  );
  assert.equal(
    (await send("/v1/reports/orders", a.auditor)).json().orders[0].linkId,
    undefined,
  );
  assert.equal(
    JSON.stringify(report).includes(initial.checkout.slice(11)),
    false,
  );
  for (const op of ["recover", "rotate", "revoke"]) {
    await post(prefix + "/" + op, a.auditor, 403);
    await post(prefix + "/" + op, b.operator, 409);
    await post(prefix + "/" + op, undefined, 401);
  }
  assert.deepEqual(
    await post(prefix + "/recover", a.operator, 200, "recover-key"),
    initial,
  );
  const [rot1, rot2] = await Promise.all(
    [1, 2].map(() => post(prefix + "/rotate", a.operator, 200, "rotate-key")),
  );
  assert.deepEqual(rot1, rot2);
  assert.notEqual(rot1.checkout, initial.checkout);
  await post(prefix + "/recover", a.operator, 409, "recover-key");
  await post(base, a.operator, 409, "issue-key");
  await post(prefix + "/revoke", a.operator, 409);
  assert.equal((await send(original)).statusCode, 404);
  assert.equal(
    (await send(original + "/payments", undefined, { simulate: true }))
      .statusCode,
    404,
  );
  const current = base + "/" + rot1.id;
  assert.equal((await send(rot1.checkout.slice(2))).statusCode, 200);
  const freeze = async (frozen: boolean) =>
    assert.equal(
      (await send("/v1/organization/freeze", a.approver, { frozen }))
        .statusCode,
      200,
    );
  await freeze(true);
  await post(current + "/recover", a.operator, 403);
  await post(current + "/rotate", a.operator, 403);
  await post(current + "/revoke", a.operator, 200, "revoke-key");
  await post(base, a.operator, 403);
  await freeze(false);
  assert.equal((await send(invoice, a.operator)).json().state, "Draft");
  const third = await post(base, a.operator);
  await post(current + "/revoke", a.operator, 200, "revoke-key");
  await post(prefix + "/rotate", a.operator, 409, "rotate-key");
  assert.equal((await send(third.checkout.slice(2))).statusCode, 200);
  const history = await db.tx((q) =>
    q("SELECT revoked FROM links WHERE invoice=$1", [invoice.split("/").pop()]),
  );
  assert.equal(history.length, 3);
  assert.equal(history.filter((x) => !x.revoked).length, 1);
  const audit = (await send("/v1/reports/audit", a.auditor)).json();
  assert.equal(
    audit.filter((x: { event: string }) => x.event.endsWith("/rotate")).length,
    1,
  );
  assert.ok(!JSON.stringify(audit).includes(third.checkout.slice(11)));
  await post(invoice + "/cancel", a.operator);
  await post(base + "/" + third.id + "/recover", a.operator, 409);
  assert.equal((await send(third.checkout.slice(2))).statusCode, 404);
  // Whichever acquires the tenant lock first wins. Neither outcome permits two intents.
  const race = (await draft()) + "/payment-requests";
  const active = await post(race, a.operator);
  const [payment, rotation] = await Promise.all([
    send(active.checkout.slice(2) + "/payments", undefined, { simulate: true }),
    send(race + "/" + active.id + "/rotate", a.operator, {}),
  ]);
  if (payment.statusCode === 200) {
    assert.equal(rotation.statusCode, 409);
    await post(race + "/" + active.id + "/revoke", a.operator, 409);
  } else {
    assert.equal(payment.statusCode, 404);
    assert.equal(rotation.statusCode, 200);
    assert.equal(
      (await send(rotation.json().checkout.slice(2))).statusCode,
      200,
    );
  }
});

test("receipts reconcile with exact tenant totals and CSV through worker retries", async (t) => {
  const db = await database(process.env.TEST_DATABASE_URL);
  t.after(() => db.close());
  await migrate(db);
  const actor = await provision(db, "Reporting");
  const outsider = await provision(db, "Separate");
  const app = await api(db, secret());
  t.after(() => app.close());
  const get = async (path: string, key = actor.operator, status = 200) => {
    const response = await app.inject({
      url: path,
      headers: { authorization: "Bearer " + key },
    });
    assert.equal(response.statusCode, status);
    return response.json();
  };
  const post = async (url: string, payload: object, key = actor.operator) => {
    const response = await app.inject({
      url,
      method: "POST",
      payload,
      headers: {
        authorization: "Bearer " + key,
        "idempotency-key": randomUUID(),
      },
    });
    assert.equal(response.statusCode, 200);
    return response.json();
  };
  const input = {
    mint: "MOCK_USD",
    recipient: "mock-merchant",
    description: "private-reporting-fixture",
    amount: "18446744073709551615",
    reference: "REPORT-1",
    expiry: new Date(Date.now() + 360000).toISOString(),
  };
  const invoice = (await post("/v1/invoices", input)).id;
  await db.tx((q) =>
    q("UPDATE orders SET created='2024-02-29T23:59:59.999999Z' WHERE id=$1", [
      invoice,
    ]),
  );
  const link = await post("/v1/invoices/" + invoice + "/payment-requests", {});
  const inbound = (
    await post(link.checkout.slice(2) + "/payments", { simulate: true })
  ).id;
  const path = "/v1/payments/" + inbound;
  const pending = await get(path);
  assert.equal(pending.orderId, invoice);
  assert.equal(pending.amount, input.amount);
  assert.equal(pending.state, "Processing");
  assert.equal(pending.simulated_at, null);
  await get(path, actor.auditor, 403);
  await get(path, outsider.operator, 404);
  const report = "/v1/reports/";
  const list = await get(report + "orders");
  assert.equal(list.orders[0].paymentId, inbound);
  assert.equal(
    (await get(report + "orders", actor.auditor)).orders[0].paymentId,
    undefined,
  );
  const series = report + "cash-flow";
  await get(series + "?tenant=other", actor.auditor, 400);
  const emptyFlow = await get(series, actor.auditor);
  assert.equal(emptyFlow.mint, "MOCK_USD");
  assert.equal(emptyFlow.days.length, 30);
  for (const [i, day] of emptyFlow.days.entries()) {
    assert.equal(day.incoming, "0");
    assert.equal(day.outgoing, "0");
    if (i) assert.equal(Date.parse(day.date) - Date.parse(emptyFlow.days[i-1].date), 86400000);
  }
  const completed = report + "orders?completedOn=";
  await get(completed + "2026-02-29", actor.auditor, 400);
  await get(completed + "2026-02-28&queue=pending", actor.auditor, 400);
  assert.deepEqual((await get(completed + emptyFlow.days.at(-1).date)).orders, []);
  const totals = async () => get(report + "volume", actor.auditor);
  assert.equal((await totals()).processing, "1");
  assert.equal((await totals()).simulated, "0");
  const payout = (await post("/v1/payouts", { ...input, amount: "7" })).id;
  const route = "/v1/payouts/" + payout;
  const { reviewHash } = await get(route);
  await post(route + "/approve", { reviewHash }, actor.approver);
  const outbound = (await post(route + "/prepare", { reviewHash })).id;
  const csv = async (key = actor.auditor) => {
    const response = await app.inject({
      url: report + "export",
      headers: { authorization: "Bearer " + key },
    });
    assert.equal(response.statusCode, 200);
    assert.match(response.headers["content-type"] as string, /text\/csv/);
    return response.body;
  };
  assert.match(await csv(), /Processing/);
  await assert.rejects(
    db.tx((q) =>
      q("UPDATE payments SET simulated_at=clock_timestamp() WHERE id=$1", [
        inbound,
      ]),
    ),
  );
  await assert.rejects(
    db.tx((q) => q("UPDATE orders SET amount=1 WHERE id=$1", [invoice])),
  );
  await Promise.all([simulate(db), simulate(db)]);
  assert.equal(await simulate(db), 0);
  const receipt = await get(path);
  assert.equal(receipt.state, "Simulated");
  assert.equal(receipt.verified, false);
  assert.equal(receipt.signature, null);
  assert.equal(receipt.fee, "0");
  assert.ok(Date.parse(receipt.simulated_at) >= Date.parse(receipt.created));
  const outgoing = await get("/v1/payments/" + outbound);
  assert.equal(outgoing.kind, "payout");
  assert.equal(outgoing.orderId, payout);
  const flow = await get(series, actor.auditor);
  const byDate = (timestamp: string) =>
    flow.days.find((day: { date: string }) => day.date === timestamp.slice(0, 10));
  assert.equal(byDate(receipt.simulated_at).incoming, input.amount);
  assert.equal(byDate(outgoing.simulated_at).outgoing, "7");
  const selected = completed + receipt.simulated_at.slice(0, 10);
  const completedPage = await get(selected, actor.auditor);
  assert.ok(completedPage.orders.some((row: { id: string }) => row.id === invoice));
  assert.equal(completedPage.orders[0].paymentId, undefined);
  assert.deepEqual((await get(selected, outsider.auditor)).orders, []);
  assert.deepEqual((await get(completed + "2000-01-01")).orders, []);
  if (receipt.simulated_at.slice(0, 10) === outgoing.simulated_at.slice(0, 10)) {
    const first = await get(selected + "&limit=1");
    const second = await get(selected + "&limit=1&before=" + first.next);
    assert.deepEqual(new Set([first.orders[0].id, second.orders[0].id]), new Set([invoice, payout]));
    assert.equal(second.next, null);
  }
  const isolated = await get(series, outsider.auditor);
  for (const day of isolated.days) {
    assert.equal(day.incoming, "0");
    assert.equal(day.outgoing, "0");
  }
  assert.deepEqual(await totals(), {
    network: "mock",
    mint: "MOCK_USD",
    simulated: "18446744073709551622",
    simulatedIncoming: input.amount,
    simulatedOutgoing: "7",
    verifiedPrincipal: "0",
    earnedFees: "0",
    processing: "0",
    reviewRequired: "0",
  });
  for (const [reference, created] of [
    ["LOWER", "2024-02-29T00:00:00Z"],
    ["UPPER", "2024-03-01T00:00:00Z"],
  ] as const) {
    const draft = await post("/v1/invoices", { ...input, reference });
    await db.tx((q) =>
      q("UPDATE orders SET created=$2 WHERE id=$1", [draft.id, created]),
    );
  }
  const text = await csv();
  const lines = text.split("\r\n");
  assert.equal(lines.length, 5);
  const range = "?from=2024-02-29&through=2024-02-29";
  const filtered = await app.inject({
    url: report + "export" + range,
    headers: { authorization: "Bearer " + actor.auditor },
  });
  assert.equal(filtered.statusCode, 200);
  assert.match(
    String(filtered.headers["content-disposition"]),
    /mock-orders-2024-02-29-to-2024-02-29.csv/,
  );
  assert.deepEqual(JSON.parse(String(filtered.headers["x-export-summary"])), {
    rows: 2,
    incoming: input.amount,
    outgoing: "0",
    processing: 0,
    review: 0,
  });
  assert.equal(filtered.body.split("\r\n").length, 3);
  assert.match(filtered.body, /LOWER/);
  assert.match(filtered.body, /REPORT-1/);
  assert.doesNotMatch(filtered.body, /UPPER/);
  const subset = async (query: string, key = actor.auditor) => {
    const result = await app.inject({
      url: report + "export" + query,
      headers: { authorization: "Bearer " + key },
    });
    assert.equal(result.statusCode, 200);
    const summary = JSON.parse(String(result.headers["x-export-summary"]));
    const volume = await get(report + "volume" + query, key);
    assert.equal(summary.incoming, volume.simulatedIncoming);
    assert.equal(summary.outgoing, volume.simulatedOutgoing);
    assert.equal(result.body.split("\r\n").length, summary.rows + 1);
    return { summary, result };
  };
  const sales = await subset(range + "&kind=invoice&state=Simulated");
  assert.equal(sales.summary.rows, 1);
  assert.equal(sales.summary.incoming, input.amount);
  assert.match(
    String(sales.result.headers["content-disposition"]),
    /2024-02-29-invoice-Simulated.csv/,
  );
  const payouts = await subset("?kind=payout");
  assert.equal(payouts.summary.rows, 1);
  assert.equal(payouts.summary.outgoing, "7");
  assert.equal((await subset("?state=Draft")).summary.rows, 2);
  assert.equal((await subset("?kind=payout&state=Draft")).summary.rows, 0);
  assert.equal(
    (await subset("?state=Simulated", outsider.auditor)).summary.rows,
    0,
  );
  const period = await get(report + "volume" + range, actor.auditor);
  assert.equal(period.simulatedIncoming, input.amount);
  assert.equal(period.simulatedOutgoing, "0");
  const empty = await app.inject({
    url: report + "export" + range,
    headers: { authorization: "Bearer " + outsider.auditor },
  });
  assert.equal(empty.body.split("\r\n").length, 1);
  assert.equal(JSON.parse(String(empty.headers["x-export-summary"])).rows, 0);
  for (const endpoint of ["volume", "export"]) {
    await get(report + endpoint + range, "invalid", 401);
    for (const bad of [
      "from=2024-03-01",
      "through=2024-02-29",
      "kind=refund",
      "kind=invoice&kind=payout",
      "state=Paid",
      "state=Draft&state=Approved",
      "state=",

      "from=2023-02-29&through=2024-03-01",
      "from=2024-03-01&through=2024-02-29",
      "from=2024-03-01&from=2024-03-02&through=2024-03-04",
      "tenant=other",
    ])
      await get(report + endpoint + "?" + bad, actor.auditor, 400);
  }
  const row = lines.find((x) => x.includes(inbound))!.split(",");
  assert.equal(row[1], invoice);
  assert.equal(row[4], input.amount);
  assert.equal(row[8], receipt.id);
  assert.equal(row[11], receipt.created);
  assert.equal(row[12], receipt.simulated_at);
  assert.equal(row[14], "false");
  for (const value of [
    input.description,
    link.checkout.slice(11),
    actor.operator!,
    input.recipient,
  ])
    assert.ok(!text.includes(value));
  assert.equal((await csv(outsider.auditor)).split("\r\n").length, 1);
  await assert.rejects(
    db.tx((q) =>
      q("UPDATE payments SET simulated_at=NULL WHERE id=$1", [inbound]),
    ),
  );
  await assert.rejects(
    db.tx((q) => q("DELETE FROM payments WHERE id=$1", [inbound])),
  );
  await assert.rejects(
    db.tx((q) => q("UPDATE orders SET state='Draft' WHERE id=$1", [invoice])),
  );
});

test(
  "credential lifecycle, role boundaries and approval invalidation",
  credentialLifecycle,
);

test(
  "audit history joins related subjects, preserves snapshots and isolates tenants",
  auditHistory,
);

test("queue visibility, pagination, readiness and recovery", operations);
test(
  "bounded CSV batches preserve one snapshot and release resources on cancellation",
  largeExport,
);
test(
  "payout rejection and withdrawal bind revision, actor and state before processing",
  payoutStop,
);
test(
  "payout revision history preserves terms and approvals with tenant-scoped pagination",
  revisionHistory,
);

test(
  "credential expiry releases reservations and preserves queued payments",
  approvalExpiry,
);

test(
  "agent proposals enforce shared budgets and isolated status",
  agentProposals,
);

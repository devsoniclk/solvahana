import test from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { randomUUID } from "node:crypto";
import { createServer } from "node:http";
import {
  database,
  migrate,
  provision,
} from "../build/services/api/database.js";
import { api } from "../build/services/api/api.js";
import { issueCredential } from "../build/services/api/credentials.js";
import { createAgent, createReports, SolVahanaError } from "../sdk/index.js";

async function rpc(port, key, proposal, id) {
  const child = spawn(
    process.execPath,
    ["sdk/mcp.js", ...(proposal ? ["--agent"] : [])],
    {
      env: {
        SOLVAHANA_PORT: String(port),
        [proposal ? "SOLVAHANA_AGENT_KEY" : "SOLVAHANA_AUDITOR_KEY"]: key,
      },
    },
  );
  let output = "",
    errors = "";
  child.stdout.on("data", (data) => (output += data));
  child.stderr.on("data", (data) => (errors += data));
  const closed = once(child, "close");
  const call = (name, args = {}) => ["tools/call", { name, arguments: args }];
  const messages = [
    ["tools/list"],
    [
      "initialize",
      {
        protocolVersion: "2025-06-18",
        capabilities: {},
        clientInfo: { name: "test", version: "1" },
      },
    ],
    ["notifications/initialized"],
    ["tools/list"],
    call("orders"),
    call("volume"),
    call("operations"),
    call("approve"),
    call("__proto__"),
    call("orders", { tenant: "another" }),
    call("orders", { limit: 26 }),
    ["ping"],
    call("policies"),
    call("volume", { kind: "invoice", state: "Draft" }),
    call("volume", { kind: "other" }),
    call("audit", { limit: 1 }),
    call("audit", { tenant: "other" }),
    call("cashFlow", { days: 30 }),
    call("cashFlow", { tenant: "other" }),
    call("cashFlow", { days: 3 }),
  ];
  if (proposal)
    messages.splice(
      4,
      Infinity,
      call("propose", proposal),
      call("status", { id }),
      call("approve"),
      call("orders"),
      call("propose", { ...proposal, recipient: "other" }),
      call("propose", {}),
      call("status", { id: "../access" }),
      call("prepare"),
      call("propose", { ...proposal, amount: "2" }),
      call("budget"),
      call("budget", { tenant: "other" }),
      call("outcome", { idempotencyKey: proposal.idempotencyKey }),
      call("outcome", {}),
    );
  child.stdin.end(
    messages
      .map(([method, params], i) =>
        JSON.stringify({
          jsonrpc: "2.0",
          id: i === 2 ? undefined : i,
          method,
          params,
        }),
      )
      .join("\n") + "\n",
  );
  assert.equal((await closed)[0], 0);
  assert.equal(errors, "");
  assert.ok(!output.includes(key));
  return Object.fromEntries(
    output
      .trim()
      .split("\n")
      .map((line) => {
        const msg = JSON.parse(line);
        return [msg.id, msg];
      }),
  );
}
test("SDK and MCP enforce tenant, scope and read-only boundaries", async (t) => {
  const db = await database(process.env.TEST_DATABASE_URL);
  t.after(() => db.close());
  await migrate(db);
  const keys = await provision(db, "SDK");
  const other = await provision(db, "Other SDK");
  const app = await api(db, randomUUID());
  t.after(() => app.close());
  const methods = [];
  app.addHook("onRequest", async (req) => {
    methods.push(req.method);
  });
  for (const [key, reference] of [
    [keys.operator, "VISIBLE"],
    [keys.operator, "SECOND"],
    [other.operator, "OTHER"],
  ]) {
    const response = await app.inject({
      url: "/v1/invoices",
      method: "POST",
      headers: {
        authorization: "Bearer " + key,
        "idempotency-key": randomUUID(),
      },
      payload: {
        reference,
        amount: "50",
        mint: "MOCK_USD",
        recipient: "mock-merchant",
        expiry: new Date(Date.now() + 100000).toISOString(),
      },
    });
    assert.equal(response.statusCode, 200);
  }
  methods.length = 0;
  const port = Number(
    new URL(await app.listen({ port: 0, host: "127.0.0.1" })).port,
  );
  const client = createReports({ port, key: keys.auditor });
  const { orders } = await client.orders({ reference: "VISIBLE" });
  assert.equal(orders[0].amount, "50");
  assert.equal(orders[0].recipient, undefined);
  assert.equal(orders[0].description, undefined);
  assert.deepEqual((await client.orders({ reference: "OTHER" })).orders, []);
  assert.deepEqual((await client.orders({ completedOn: "2024-02-29", reference: "VISIBLE" })).orders, []);
  for (const key of [keys.operator, keys.approver, "invalid"])
    await assert.rejects(createReports({ port, key }).volume());
  for (const filter of [
    { queue: "any" },
    { completedOn: "2025-02-29" },
    { completedOn: "2024-02-29", queue: "pending" },
    { before: "../" },
    { limit: 0 },
    { reference: "x&y" },
    { url: "http://example.org" },
  ])
    await assert.rejects(client.orders(filter));
  const r = await rpc(port, keys.auditor);
  assert.equal(r[0].error.code, -32002);
  assert.equal(r[1].result.protocolVersion, "2025-06-18");
  assert.equal(r[2], undefined);
  assert.deepEqual(
    r[3].result.tools.map((t) => t.name),
    ["orders", "volume", "operations", "policies", "audit", "cashFlow"],
  );
  assert.deepEqual(r[4].result.structuredContent.orders, (await client.orders()).orders);
  const month = await client.cashFlow({ days: 30 });
  assert.deepEqual(r[17].result.structuredContent, month);
  assert.equal(r[18].error.code, -32602);
  assert.equal(r[19].result.isError, true);
  assert.equal(month.days.length, 30);
  assert.equal(month.net, "0");
  await assert.rejects(createReports({ port, key: keys.operator }).cashFlow(), /auditor-only/);
  const first = await client.audit({ limit: 1 });
  assert.deepEqual(r[15].result.structuredContent, first);
  assert.equal(r[16].error.code, -32602);
  assert.equal(first.events[0].reference, "SECOND");
  assert.equal(first.next, first.events[0].id);
  assert.equal(typeof first.next, "string");
  const older = await client.audit({ before: first.next });
  assert.equal(older.next, null);
  assert.equal(older.events[0].reference, "VISIBLE");
  assert.ok(older.events.every(e => e.reference !== "OTHER"));
  const event = older.events[0];
  assert.equal(event.orderId, orders[0].id);
  assert.deepEqual(await client.audit({
    orderId: event.orderId, correlationId: event.correlationId,
  }), { events: [event], next: null });
  const foreign = createReports({ port, key: other.auditor });
  await assert.rejects(foreign.audit({ orderId: event.orderId }), { status: 404 });
  await assert.rejects(createReports({ port, key: keys.operator }).audit(), /auditor-only/);
  for (const filters of [{ before: 3 }, { before: "9223372036854775808" },
    { limit: 101 }, { orderId: "../" }, { correlationId: "bad" }, { tenant: "other" }])
    await assert.rejects(client.audit(filters), /Invalid/);
  assert.deepEqual(await client.audit({ before: "9223372036854775807" }), await client.audit());
  assert.equal(r[5].result.structuredContent.network, "mock");
  assert.equal(r[6].result.structuredContent.queue.pending, "0");
  for (const i of [7, 8, 9]) assert.equal(r[i].error.code, -32602);
  assert.equal(r[10].result.isError, true);
  assert.deepEqual(r[11].result, {});
  assert.deepEqual(r[12].result.structuredContent, await client.policies());
  assert.equal(r[12].result.structuredContent.versions[0].version, 0);
  assert.deepEqual(
    r[13].result.structuredContent,
    await client.volume({ kind: "invoice", state: "Draft" }),
  );
  assert.equal(r[14].result.isError, true);
  await assert.rejects(client.volume({ from: "2024-03-01" }));
  await assert.rejects(client.volume({ state: "Paid" }));
  for (const bad of [{ before: 0 }, { limit: 51 }, { tenant: "other" }])
    await assert.rejects(client.policies(bad));
  assert.equal((await rpc(port, keys.operator))[4].result.isError, true);
  assert.ok(methods.length > 0 && methods.every((method) => method === "GET"));
});
test("SDK refuses redirects and invalid ports", async (t) => {
  assert.throws(() => createReports({ port: 0, key: "x" }));
  const paths = [];
  const server = createServer((req, res) => {
    paths.push(req.url);
    res.writeHead(302, { Location: "/redirect" });
    res.end();
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => server.close());
  await assert.rejects(
    createReports({ port: server.address().port, key: "test" }).operations(),
  );
  assert.deepEqual(paths, ["/v1/access"]);
});

test("proposal SDK and MCP limit agent access and replay a single draft", async (t) => {
  const db = await database(process.env.TEST_DATABASE_URL);
  t.after(() => db.close());
  await migrate(db);
  const keys = await provision(db, "Proposal SDK");
  const app = await api(db, randomUUID());
  t.after(() => app.close());
  const port = Number(
    new URL(await app.listen({ port: 0, host: "127.0.0.1" })).port,
  );
  const { tenant } = (
    await app.inject({
      url: "/v1/access",
      headers: { authorization: "Bearer " + keys.operator },
    })
  ).json();
  const issue = () => db.tx((q) => issueCredential(q, tenant, "agent"));
  const agent = await issue();
  const client = createAgent({ key: agent.key, port });
  const input = {
    reference: "SDK-1",
    amount: "1",
    expiry: new Date(Date.now() + 360000).toISOString(),
    idempotencyKey: randomUUID(),
  };
  // Drop the first reply only after the API has committed the draft.
  const attempts = [];
  const proxy = createServer(async (req, res) => {
    let payload = "";
    for await (const chunk of req) payload += chunk;
    attempts.push([req.url, req.headers["idempotency-key"], payload]);
    const result = await app.inject({
      method: "POST",
      url: req.url,
      headers: req.headers,
      payload,
    });
    if (attempts.length === 1) {
      res.destroy();
      return;
    }
    res.writeHead(result.statusCode, { "content-type": "application/json" });
    res.end(result.body);
  });
  proxy.listen(0, "127.0.0.1");
  await once(proxy, "listening");
  t.after(() => proxy.close());
  const { id } = await createAgent({
    port: proxy.address().port,
    key: agent.key,
  }).propose(input);
  assert.equal(attempts.length, 2);
  assert.deepEqual(attempts[0], attempts[1]);
  assert.equal(attempts[0][1], input.idempotencyKey);
  assert.equal((await client.budget()).requestsLeft, 99);

  const lookup = { idempotencyKey: input.idempotencyKey };
  const committed = { state: "Committed", id };
  assert.deepEqual(await client.outcome(lookup), committed);
  assert.deepEqual(await client.outcome({ idempotencyKey: randomUUID() }), {
    state: "Unknown",
  });
  const other = createAgent({ key: (await issue()).key, port });
  assert.deepEqual(await other.outcome(lookup), { state: "Unknown" });
  await assert.rejects(client.outcome({ ...lookup, tenant }), /Invalid/);
  await assert.rejects(client.outcome({ idempotencyKey: "short" }), /Invalid/);
  await assert.rejects(createAgent({ key: keys.operator, port }).outcome(lookup),
    { status: 403 });
  assert.equal((await client.budget()).requestsLeft, 99);
  const status = await client.status({ id });
  assert.equal(status.state, "Draft");
  assert.equal(status.recipient, "mock-merchant");
  assert.equal(status.reviewHash, undefined);
  await assert.rejects(
    createAgent({ port, key: (await issue()).key }).status({ id }),
  );
  for (const extra of [
    { tenant },
    { amount: "10000001" },
    { amount: 1 },
    { idempotencyKey: "" },
    { url: "other" },
  ])
    await assert.rejects(client.propose({ ...input, ...extra }), /Invalid/);
  const r = await rpc(port, agent.key, input, id);
  assert.equal(r[1].result.serverInfo.name, "solvahana-agent");
  assert.deepEqual(
    r[3].result.tools.map((tool) => [tool.name, tool.annotations.readOnlyHint]),
    [
      ["propose", false],
      ["budget", true],
      ["status", true],
      ["outcome", true],
    ],
  );
  const budget = await client.budget();
  assert.equal(budget.remaining, "49999999");
  assert.deepEqual(r[13].result.structuredContent, budget);
  assert.equal(r[14].error.code, -32602);
  assert.deepEqual(r[15].result.structuredContent, committed);
  assert.equal(r[16].error.code, -32602);
  assert.deepEqual(r[4].result.structuredContent, { id });
  assert.deepEqual(r[5].result.structuredContent, status);
  for (const n of [6, 7, 8, 9, 11]) assert.equal(r[n].error.code, -32602);
  for (const n of [10, 12]) assert.equal(r[n].result.isError, true);
  const conflict = JSON.parse(r[12].result.content[0].text);
  assert.equal(conflict.code, "key_conflict");
  assert.equal(conflict.status, 409);
  assert.equal(conflict.attempts, 1);
  assert.equal(conflict.retryable, false);
  assert.ok(conflict.correlationId);
  assert.equal(
    (await rpc(port, keys.operator, input, id))[4].result.isError,
    true,
  );
  await db.tx((q) =>
    q(
      "UPDATE credentials SET scopes=array_append(scopes,'payouts:write') WHERE id=$1",
      [agent.id],
    ),
  );
  await assert.rejects(client.status({ id }));
  await assert.rejects(
    client.propose({
      ...input,
      reference: "SDK-2",
      idempotencyKey: randomUUID(),
    }),
  );
  const denied = await app.inject({
    method: "POST",
    url: "/v1/payouts",
    headers: { authorization: "Bearer " + agent.key },
    payload: {},
  });
  assert.equal(denied.statusCode, 403);
});

test("SDK bounds retries, honors server cooldowns and redacts failures", async (t) => {
  let calls = 0;
  let respond;
  const key = "private-test-value";
  const correlationId = randomUUID();
  const server = createServer((req, res) => {
    calls++;
    respond(res);
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => {
    server.closeAllConnections();
    server.close();
  });
  const options = { port: server.address().port, key };
  const client = createAgent(options);
  for (const invalid of [
    { retries: 3 },
    { retries: -1 },
    { timeoutMs: 0 },
    { timeoutMs: 5001 },
  ])
    assert.throws(() => createAgent({ ...options, ...invalid }));
  respond = (res) => {
    if (calls === 1) {
      res.writeHead(503);
      res.end();
      return;
    }
    res.end(JSON.stringify({ remaining: "27" }));
  };
  assert.equal((await client.budget()).remaining, "27");
  assert.equal(calls, 2);
  calls = 0;
  respond = (res) => {
    res.writeHead(502);
    res.end();
  };
  await assert.rejects(client.budget(), {
    status: 502,
    attempts: 3,
    retryable: true,
  });
  assert.equal(calls, 3);
  await assert.rejects(createAgent({ ...options, retries: 0 }).budget(), {
    attempts: 1,
  });
  assert.equal(calls, 4);
  for (const [status, header] of [
    [429, "60"],
    [503, new Date(Date.now() + 60000).toUTCString()],
    [403, "0"],
    [409, "0"],
    [400, "0"],
  ]) {
    calls = 0;
    respond = (res) => {
      res.writeHead(status, {
        "retry-after": header,
        "content-type": "application/json",
        "x-request-id": correlationId,
      });
      res.end(JSON.stringify({ code: key, message: key }));
    };
    await assert.rejects(client.budget(), (error) => {
      assert.ok(error instanceof SolVahanaError);
      assert.equal(error.status, status);
      assert.equal(error.correlationId, correlationId);
      assert.ok(!JSON.stringify(error).includes(key));
      assert.ok(!error.message.includes(key));
      assert.equal(error.retryable, status === 429 || status === 503);
      if (error.retryable) assert.ok(error.retryAfterMs > 2000);
      return true;
    });
    assert.equal(calls, 1);
  }
  calls = 0;
  respond = (res) => res.end("malformed");
  await assert.rejects(client.budget(), {
    code: "invalid_response",
    retryable: false,
  });
  assert.equal(calls, 1);
  respond = () => {};
  await assert.rejects(
    createAgent({ ...options, retries: 1, timeoutMs: 50 }).budget(),
    { code: "timeout", attempts: 2 },
  );
});

test("audit cursors preserve big integers and reject stalled or mismatched pages", async (t) => {
  let cursor = "9007199254740993";
  let id = cursor;
  const server = createServer((req, res) => {
    res.setHeader("content-type", "application/json");
    if (req.url === "/v1/access")
      return res.end(JSON.stringify({ scopes: ["reports:read"] }));
    res.setHeader("x-next-cursor", cursor);
    res.end(JSON.stringify([{ id, event: "example", privateField: "omit" }]));
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => server.close());
  const client = createReports({ port: server.address().port, key: "test" });
  const page = await client.audit();
  assert.equal(page.next, "9007199254740993");
  assert.equal(page.events[0].privateField, undefined);
  await assert.rejects(client.audit({ before: page.next }), /Invalid audit sequence/);
  cursor = "9007199254740992";
  await assert.rejects(client.audit(), /Invalid audit page/);
  id = cursor;
  assert.equal((await client.audit({ before: page.next })).next, cursor);
  cursor = "invalid";
  await assert.rejects(client.audit(), /Invalid audit page/);
});

test("cash flow keeps UTC boundaries, signed totals and exact atomic units", async (t) => {
  const days = Array.from({ length: 30 }, (_, i) => ({
    date: new Date(Date.UTC(2024, 1, i+1)).toISOString().slice(0,10),
    incoming: "0", outgoing: "0",
  }));
  days[22].incoming = "100";
  days[23].outgoing = "18446744073709551615";
  days[28].incoming = "9007199254740993";
  days[29].outgoing = "2";
  days[29].privateField = "omit";
  let payload = {mint:"MOCK_USD",days};
  let calls = 0;
  const server = createServer((req,res) => {
    calls++;
    res.setHeader("content-type","application/json");
    res.end(JSON.stringify(req.url === "/v1/access" ? {scopes:["reports:read"]} : payload));
  });
  server.listen(0,"127.0.0.1");
  await once(server,"listening");
  t.after(() => server.close());
  const client = createReports({port:server.address().port,key:"test"});
  for (const filter of [null, [], {days:"7"}, {days:8}, {days:null}, {tenant:"other"}])
    await assert.rejects(client.cashFlow(filter), /Invalid cash flow/);
  assert.equal(calls,0);
  const week = await client.cashFlow();
  assert.equal(week.from,"2024-02-24");
  assert.equal(week.through,"2024-03-01");
  assert.equal(week.days.length,7);
  assert.equal(week.days.at(-1).privateField,undefined);
  assert.equal(week.incoming,"9007199254740993");
  assert.equal(week.outgoing,"18446744073709551617");
  assert.equal(week.net,String(9007199254740993n-18446744073709551617n));
  assert.equal((await client.cashFlow({days:30})).incoming,"9007199254741093");
  for (const change of [{date:"2024-02-30"}, {date:days[27].date}, {incoming:12}, {outgoing:"-1"}]) {
    payload = {mint:"MOCK_USD",days:days.map((day,i) => i===28 ? {...day,...change} : day)};
    await assert.rejects(client.cashFlow(),/Invalid cash flow/);
  }
  payload = {mint:"MOCK_USD",days:days.slice(1)};
  await assert.rejects(client.cashFlow(),/Invalid cash flow/);
});

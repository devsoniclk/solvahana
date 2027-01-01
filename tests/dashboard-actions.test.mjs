import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { runInNewContext } from "node:vm";
import { webcrypto } from "node:crypto";

const script = readFileSync("apps/dashboard/app.js", "utf8");
function dashboard(responses) {
  const elements = new Map(),
    calls = [];
  const element = () => ({
    children: [],
    append(...nodes) {
      this.children.push(...nodes);
    },
  });
  function get(id) {
    if (!elements.has(id)) elements.set(id, element());
    return elements.get(id);
  }
  const context = {
    document: { createElement: element, getElementById: get },
    window: {},
    location: { hash: "", search: "" },
    crypto: webcrypto,
    AbortSignal,
    AbortController,
    fetch: async (path, options) => {
      calls.push({ path, ...options });
      const response = responses.shift();
      if (response instanceof Error) throw response;
      return response;
    },
  };
  runInNewContext(script + '\nkey="operator";refresh=async()=>{};', context);
  return {
    calls,
    get,
    retryDelay: context.retryDelay,
    draftUnits: context.draftUnits,
    summarizeFlow: context.summarizeFlow,
    compareFlow: context.compareFlow,
    validateFlow: context.validateFlow,
    flowExport: context.flowExport,
    submit: () => context.request("/v1/invoices", { reference: "INV-123" }),
  };
}

test("lost dashboard reply checks the same request without replaying the write", async () => {
  const page = dashboard([
    Error("dropped"),
    Response.json({ state: "Committed", id: "invoice-id" }),
  ]);
  assert.equal((await page.submit()).id, "invoice-id");
  const [post, check] = page.calls;
  assert.equal(post.method, "POST");
  assert.equal(check.method, "GET");
  assert.equal(check.path, "/v1/mutations/status");
  assert.equal(check.body, undefined);
  assert.ok(post.headers["Idempotency-Key"]);
  assert.equal(
    post.headers["Idempotency-Key"],
    check.headers["Idempotency-Key"],
  );
  assert.equal(check.headers.Authorization, post.headers.Authorization);
  assert.equal(page.calls.length, 2);
});

test("unknown outcome stays available for read-only rechecks", async () => {
  const page = dashboard([
    Response.json({ message: "unavailable" }, { status: 503 }),
    Response.json({ state: "Unknown" }),
    Error("offline"),
    Response.json({ state: "Committed", id: "invoice-id" }),
  ]);
  await assert.rejects(page.submit(), /could not confirm/i);
  const [, message, check] = page.get("action-checks").children[0].children;
  assert.match(message.textContent, /unknown/);
  await check.onclick();
  assert.match(message.textContent, /unknown/);
  await check.onclick();
  assert.match(message.textContent, /invoice-id/);
  assert.equal(check.hidden, true);
  assert.deepEqual(
    page.calls.map((c) => c.method),
    ["POST", "GET", "GET", "GET"],
  );
  assert.equal(
    new Set(page.calls.map((c) => c.headers["Idempotency-Key"])).size,
    1,
  );
});

test("dashboard validation conflicts do not trigger outcome checks", async () => {
  const page = dashboard([
    Response.json(
      { message: "duplicate reference", correlationId: "example" },
      { status: 409 },
    ),
  ]);
  await assert.rejects(page.submit(), /duplicate reference/);
  assert.equal(page.calls.length, 1);
});

test("payment drafts preserve exact atomic amounts across unit choices", () => {
  const { draftUnits } = dashboard([]);
  for (const [decimal, atomic] of [
    ["0.000001", "1"],
    ["345.000001", "345000001"],
    ["1.5", "1500000"],
    ["1", "1000000"],
    ["18446744073709.551615", "18446744073709551615"],
  ]) {
    assert.equal(draftUnits(decimal, true), atomic);
    assert.equal(draftUnits(atomic, false), atomic);
  }
  for (const input of [
    "",
    "0",
    "-1",
    "1e3",
    "01",
    "1,000",
    " 1",
    "1.0000001",
  ]) {
    assert.equal(draftUnits(input, true), null);
    assert.equal(draftUnits(input, false), null);
  }
  assert.equal(draftUnits("0.000000", true), null);
  assert.equal(draftUnits("18446744073709.551616", true), null);
  assert.equal(draftUnits("18446744073709551616", false), null);
  assert.equal(draftUnits("0.15", false), null);
});

test("cash flow keeps exact totals and a shared scale across directions", () => {
  const { summarizeFlow } = dashboard([]);
  const flow = summarizeFlow([
    { incoming: "18446744073709551615", outgoing: "7" },
    { incoming: "2", outgoing: "18446744073709551616" },
  ]);
  assert.equal(flow.maximum, 18446744073709551616n);
  assert.equal(flow.incoming - flow.outgoing, -6n);
  assert.equal(summarizeFlow([{ incoming: "0", outgoing: "0" }]).maximum, 0n);
});

test("cash flow CSV mirrors daily rows without rounding, including empty days", () => {
  const { validateFlow, flowExport } = dashboard([]);
  const days = Array.from({ length: 30 }, (_, i) => ({
    date: new Date(Date.UTC(2024, 1, i + 1)).toISOString().slice(0, 10),
    incoming: "0",
    outgoing: "0",
  }));
  days[28].incoming = "18446744073709551615";
  days[29].outgoing = "1";
  const report = { mint: "MOCK_USD", days };
  const week = flowExport(validateFlow(report).slice(-7));
  assert.equal(week.filename, "mock-cash-flow-2024-02-24-to-2024-03-01.csv");
  const lines = week.csv.split("\r\n");
  assert.equal(lines.length, 9);
  assert.equal(lines[1], "2024-02-24,0.000000,0.000000,0.000000");
  assert.equal(
    lines[6],
    "2024-02-29,18446744073709.551615,0.000000,18446744073709.551615",
  );
  assert.equal(lines[7], "2024-03-01,0.000000,0.000001,-0.000001");
  assert.equal(lines[8], "");
  week.rows.forEach((row, i) => assert.equal(row.join(","), lines[i + 1]));
  assert.equal(flowExport(days).rows.length, 30);
  for (const change of [
    { date: "2024-02-30" },
    { date: days[27].date },
    { date: "=1+1" },
    { incoming: "1,2" },
    { outgoing: 1 },
  ])
    assert.throws(() =>
      validateFlow({
        ...report,
        days: days.map((day, i) => (i === 28 ? { ...day, ...change } : day)),
      }),
    );
  assert.throws(() => validateFlow({ ...report, mint: "USD" }));
  assert.throws(() => validateFlow({ ...report, days: days.slice(1) }));
});

test("cash flow compares adjacent weeks exactly including an empty current week", () => {
  const { compareFlow } = dashboard([]);
  const days = Array.from({ length: 15 }, () => ({
    incoming: "0",
    outgoing: "0",
  }));
  assert.equal(compareFlow(days.slice(-13)), null);
  days[0].incoming = "999";
  days[1].incoming = "1";
  days[7].outgoing = "9007199254740994";
  const rows = () => Array.from(compareFlow(days), (row) => Array.from(row));
  assert.deepEqual(rows(), [
    ["Net change", -9007199254740993n, 9007199254740993n],
    ["Incoming", 1n, -1n],
    ["Outgoing", 9007199254740994n, -9007199254740994n],
  ]);
  days[8].incoming = "2";
  days[14].outgoing = "9007199254740995";
  assert.deepEqual(
    rows().map((row) => row[2]),
    [0n, 1n, 1n],
  );
});

test("cash flow retry rejects malformed data and ignores superseded failures", async () => {
  let release;
  const pending = new Promise((resolve) => {
    release = resolve;
  });
  const page = dashboard([
    pending,
    { ok: true, json: async () => ({ days: [] }) },
    new Error("offline"),
  ]);
  const retry = page.get("flow-retry");
  const first = retry.onclick();
  assert.equal(retry.disabled, true);
  const second = retry.onclick();
  assert.equal(page.calls[0].signal.aborted, true);
  release({
    ok: false,
    status: 503,
    json: async () => ({ message: "unavailable" }),
  });
  await Promise.all([first, second]);
  assert.equal(retry.disabled, false);
  assert.equal(page.get("flow-updated").hidden, true);
  assert.equal(page.get("flow-save").onclick, null);
  assert.equal(page.get("flow-body").hidden, true);
  assert.match(page.get("flow-status").textContent, /unavailable/);
  await retry.onclick();
  assert.equal(retry.disabled, false);
  assert.deepEqual(
    page.calls.map((call) => call.path),
    Array(3).fill("/v1/reports/cash-flow"),
  );
});

test("a late failure cannot re-enable refresh while a newer request is pending", async () => {
  let finish;
  const page = dashboard([
    new Error("offline"),
    new Promise((resolve) => {
      finish = resolve;
    }),
  ]);
  const retry = page.get("flow-retry");
  const older = retry.onclick();
  const newer = retry.onclick();
  await older;
  assert.equal(retry.disabled, true);
  assert.match(page.get("flow-status").textContent, /Loading/);
  finish({
    ok: false,
    status: 503,
    json: async () => ({ message: "offline" }),
  });
  await newer;
  assert.equal(retry.disabled, false);
});

test("report retries back off, respect rate limits and stop on invalid requests", () => {
  const { retryDelay } = dashboard([]);
  assert.deepEqual(
    [0, 1, 2, 3, 4, 1000].map((n) => retryDelay(503, n)),
    [5, 10, 20, 40, 60, 60],
  );
  for (const status of [400, 401, 403, 404, 422])
    assert.equal(retryDelay(status, 0), 0);
  for (const status of [undefined, 408, 500, 502])
    assert.equal(retryDelay(status, 0), 5);
  assert.equal(retryDelay(429, 0), 60);
});

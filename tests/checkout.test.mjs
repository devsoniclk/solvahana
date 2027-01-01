import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { runInNewContext } from "node:vm";
import { webcrypto } from "node:crypto";
import { setImmediate as settle } from "node:timers/promises";

const script = readFileSync("apps/dashboard/app.js", "utf8");
const serverTime = "2030-01-01T00:00:00.000Z";
const quote = {
  serverTime,
  expiry: "2030-01-01T00:01:00.000Z",
  amount: "9007199254740993",
  total: "9007199254740993",
  mint: "MOCK_USD",
  tokenFee: "0",
  lamports: "0",
  recipient: "mock-merchant",
  state: "Open",
  frozen: false,
  delaySeconds: 30,
};

async function checkout(responses) {
  const elements = new Map(),
    calls = [];
  let poll,
    clock,
    time = 0;
  const element = () => ({
    textContent: "",
    dataset: {},
    children: [],
    replaceChildren() {
      this.children = [];
    },
    append(...nodes) {
      this.children.push(...nodes);
    },
  });
  const get = (id) => {
    if (!elements.has(id)) elements.set(id, element());
    return elements.get(id);
  };
  const location = { hash: "#checkout/" + "t".repeat(43), search: "" };
  runInNewContext(script, {
    window: {},
    location,
    crypto: webcrypto,
    AbortSignal,
    document: { getElementById: get, createElement: element },
    performance: { now: () => time },
    setTimeout(fn, delay) {
      poll = { fn, delay };
      return 1;
    },
    clearTimeout() {
      poll = undefined;
    },
    setInterval(fn) {
      clock = fn;
      return 2;
    },
    clearInterval() {
      clock = undefined;
    },
    fetch: async (path, options) => {
      calls.push({ path, ...options });
      const next = responses.shift();
      if (next instanceof Error) throw next;
      return {
        ok: !!next?.state,
        status: next?.status ?? 200,
        json: async () => next,
      };
    },
  });
  await settle();
  return {
    get,
    calls,
    stage: () => get("payment-stage").textContent,
    poll: () => poll,
    advance: (ms) => {
      time += ms;
      clock?.();
    },
  };
}

test("lost checkout response only triggers reads until completion", async () => {
  const page = await checkout([
    quote,
    Error("lost"),
    Error("offline"),
    { ...quote, state: "Processing", submittedAt: "2029-12-31T23:59:00Z" },
    {
      ...quote,
      state: "Simulated",
      submittedAt: serverTime,
      completedAt: serverTime,
    },
  ]);
  assert.equal(page.get("total").textContent, "9,007,199,254.740993 MOCK_USD");
  const submit = page.get("pay").onclick;
  await Promise.all([submit(), submit()]);
  assert.equal(page.stage(), "Status unavailable");
  assert.equal(page.get("pay").hidden, true);
  await page.poll().fn();
  assert.equal(page.stage(), "Processing delayed");
  await page.poll().fn();
  assert.equal(page.stage(), "Simulation complete");
  assert.equal(page.poll(), undefined);
  assert.deepEqual(
    page.calls.map((c) => c.method),
    ["GET", "POST", "GET", "GET", "GET"],
  );
});
test("manual retry preserves the request key and stops on inconsistent records", async () => {
  const page = await checkout([
    quote,
    Error("offline"),
    quote,
    { id: "accepted" },
    { ...quote, state: "ReviewRequired" },
  ]);
  await page.get("pay").onclick();
  assert.equal(page.get("pay").textContent, "Retry same request");
  await page.get("pay").onclick();
  const keys = page.calls
    .filter((c) => c.method === "POST")
    .map((c) => c.headers["Idempotency-Key"]);
  assert.equal(keys.length, 2);
  assert.ok(keys[0] && keys[0] === keys[1]);
  assert.equal(page.stage(), "Review required");
  assert.equal(page.get("pay").hidden, true);
  assert.equal(page.poll(), undefined);
});
test("freeze, server-relative expiry and revoked links stop submission", async () => {
  const page = await checkout([{ ...quote, frozen: true }, quote]);
  assert.equal(page.get("pay").hidden, true);
  await page.poll().fn();
  assert.equal(page.get("pay").hidden, false);
  page.advance(60000);
  assert.equal(page.get("pay").hidden, true);
  assert.equal(page.poll(), undefined);
  await page.get("pay").onclick();
  assert.equal(page.calls.length, 2);
  const revoked = await checkout([
    quote,
    { status: 404, message: "checkout unavailable" },
  ]);
  await revoked.get("check-status").onclick();
  assert.equal(revoked.stage(), "Link unavailable");
  assert.equal(revoked.get("details").children.length, 0);
  assert.equal(revoked.poll(), undefined);
});

import { setTimeout as sleep } from "node:timers/promises";
import { performance } from "node:perf_hooks";
import { database, migrate, provision } from "../services/api/database.js";
import { api } from "../services/api/api.js";
import { hash, secret } from "../packages/core/index.js";
import { simulate } from "../services/worker/index.js";
import { monitorWorker, pollMs } from "../services/worker/monitor.js";

const reads = [
  {
    name: "orders",
    path: "orders?limit=25",
    valid: (value: any) => value.orders.length === 25 && value.next !== null,
  },
  {
    name: "lookup",
    path: "orders?reference=LOAD-1",
    valid: (value: any) =>
      value.orders.length === 1 && value.orders[0].reference === "LOAD-1",
  },
  {
    name: "volume",
    path: "volume",
    valid: (value: any) =>
      value.simulatedIncoming === "20100" && value.reviewRequired === "0",
  },
  {
    name: "operations",
    path: "operations",
    valid: (value: any) =>
      value.queue.pending === "0" && value.worker.state === "healthy",
  },
  {
    name: "audit",
    path: "audit?limit=25",
    valid: (value: any) =>
      value.length === 25 &&
      value.every((row: any) => row.event === "mock.completed"),
  },
];

export function distribution(values: number[]) {
  if (!values.length) return null;
  const sorted = values.slice().sort((a, b) => a - b);
  const at = (fraction: number) =>
    Number(sorted[Math.ceil(sorted.length * fraction) - 1]!.toFixed(3));
  return {
    samples: values.length,
    p50: at(0.5),
    p95: at(0.95),
    p99: at(0.99),
    max: at(1),
  };
}

export async function runReadLoad(seconds = 10) {
  if (!Number.isInteger(seconds) || seconds < 1 || seconds > 10)
    throw Error("Use 1 to 10 seconds");
  // Always embedded and ephemeral. Do not resolve a host or database from the environment.
  const db = await database();
  try {
    await migrate(db);
    const keys = await provision(db, "Load fixture");
    await db.tx(async (q) => {
      const [actor] = await q(
        "SELECT id,tenant FROM credentials WHERE verifier=$1",
        [hash(keys.operator!)],
      );
      await q(
        `INSERT INTO orders(id,tenant,creator,kind,reference,mint,amount,recipient,description,expiry,state)
 SELECT gen_random_uuid(),$1,$2,'invoice','LOAD-'||n,'MOCK_USD',n,'mock-merchant','',now()+interval '1 day',
 CASE WHEN n<=200 THEN 'Processing' ELSE 'Draft' END FROM generate_series(1,1000) n`,
        [actor!.tenant, actor!.id],
      );
      await q(
        "INSERT INTO payments(id,tenant,source) SELECT gen_random_uuid(),tenant,id FROM orders WHERE tenant=$1 AND state='Processing'",
        [actor!.tenant],
      );
    });
    for (let batch = 0; batch < 4; batch++)
      if ((await simulate(db)) !== 50) throw Error("Incomplete fixture");
    const worker = monitorWorker(() => simulate(db));
    const app = await api(db, secret(), worker.status);
    const timer = setInterval(() => void worker.tick(), pollMs);
    try {
      await worker.tick();
      const clients = 16,
        rate = 100,
        planned = rate * seconds,
        maxActive = 32;
      const buckets = reads.map(() => [] as number[]);
      const totals: number[] = [],
        lag: number[] = [];
      const failures: Record<string, number> = {};
      const record = (reason: string) => {
        failures[reason] = (failures[reason] ?? 0) + 1;
      };
      async function request(index: number) {
        const route = reads[index % reads.length]!;
        const response = await app.inject({
          url: "/v1/reports/" + route.path,
          remoteAddress: "192.0.2." + (1 + (index % clients)),
          headers: { authorization: "Bearer " + keys.auditor },
        });
        if (response.statusCode !== 200) return "http_" + response.statusCode;
        if (!route.valid(response.json())) return "invalid_body";
      }
      for (let i = 0; i < 25; i++)
        if (await request(i)) throw Error("Warmup response failed validation");
      const active = new Set<Promise<void>>();
      const start = performance.now();
      let peak = 0;
      for (let i = 0; i < planned; i++) {
        // Schedule against a fixed clock so slow responses cannot lower the offered rate.
        const due = start + (1000 * i) / rate;
        while (performance.now() < due)
          await sleep(Math.max(1, due - performance.now()));
        lag.push(performance.now() - due);
        if (active.size >= maxActive) {
          record("over_capacity");
          continue;
        }
        const pending = request(i)
          .then((reason) => {
            if (reason) {
              record(reason);
              return;
            }
            const elapsed = performance.now() - due;
            totals.push(elapsed);
            buckets[i % reads.length]!.push(elapsed);
          })
          .catch(() => record("exception"))
          .finally(() => active.delete(pending));
        active.add(pending);
        peak = Math.max(peak, active.size);
      }
      await Promise.all(active);
      const durationMs = Math.max(seconds * 1000, performance.now() - start);
      const latency = distribution(totals);
      const routes = Object.fromEntries(
        reads.map((route, i) => [route.name, distribution(buckets[i]!)]),
      );
      const withinLocalTarget =
        totals.length === planned &&
        latency !== null &&
        latency.p95 <= 500 &&
        Object.values(routes).every(
          (stats) => stats !== null && stats.p95 <= 500,
        );
      return {
        mode: "Fastify injection / disposable PGlite",
        node: process.version,
        clients,
        orders: 1000,
        completedPayments: 200,
        warmup: 25,
        rate,
        seconds,
        planned,
        successful: totals.length,
        failures,
        peakInFlight: peak,
        successfulPerSecond: Number(
          ((1000 * totals.length) / durationMs).toFixed(2),
        ),
        dispatchLagMs: distribution(lag),
        latencyMs: latency,
        routesMs: routes,
        withinLocalTarget,
      };
    } finally {
      clearInterval(timer);
      await worker.stop();
      await app.close();
    }
  } finally {
    await db.close();
  }
}

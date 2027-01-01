import { timingSafeEqual } from "node:crypto";
import type { FastifyInstance } from "fastify";
import type { WorkerStatus } from "../worker/monitor.js";

const bounds = [
  0.005,
  0.01,
  0.025,
  0.05,
  0.1,
  0.25,
  0.5,
  1,
  2.5,
  5,
  10,
  Infinity,
];
const groups = ["read", "write", "export", "probe", "other"] as const;
const classes = ["1xx", "2xx", "3xx", "4xx", "5xx"] as const;

// Only fixed labels enter the registry. Never retain a request or a URL.
function group(route: string | undefined, method: string) {
  if (route === "/health" || route === "/ready") return "probe";
  if (route === "/v1/reports/export") return "export";
  if (route?.startsWith("/v1/") || route?.startsWith("/checkout/"))
    return method === "POST" ? "write" : "read";
  return "other";
}

export function registerMetrics(
  app: FastifyInstance,
  worker: WorkerStatus,
  token: string,
) {
  const expected = Buffer.from("Bearer " + token);
  const registry = new Map(
    groups.map((name) => [
      name,
      {
        codes: classes.map(() => 0),
        buckets: bounds.map(() => 0),
        sum: 0,
        count: 0,
      },
    ]),
  );
  app.addHook("onResponse", async (req, res) => {
    const route = req.routeOptions.url;
    if (route === "/metrics") return;
    const stats = registry.get(group(route, req.method))!;
    const seconds = Math.max(0, res.elapsedTime / 1000);
    stats.sum += seconds;
    stats.count++;
    const i = Math.floor(res.statusCode / 100) - 1;
    if (i >= 0 && i < classes.length) stats.codes[i] = stats.codes[i]! + 1;
    bounds.forEach((bound, j) => {
      if (seconds <= bound) stats.buckets[j] = stats.buckets[j]! + 1;
    });
  });
  app.get("/metrics", async (req, res) => {
    const provided = Buffer.from(req.headers.authorization ?? "");
    if (
      provided.length !== expected.length ||
      !timingSafeEqual(provided, expected)
    )
      return res
        .code(401)
        .header("WWW-Authenticate", "Bearer")
        .send({ code: "unauthorized" });
    const lines: string[] = [];
    const describe = (name: string, type: string, help: string) =>
      lines.push("# HELP " + name + " " + help, "# TYPE " + name + " " + type);
    const gauge = (name: string, help: string, value: number) => {
      describe(name, "gauge", help);
      lines.push(name + " " + value);
    };
    const current = worker();
    gauge(
      "solvahana_worker_healthy",
      "One when the simulation worker is healthy.",
      Number(current.state === "healthy"),
    );
    gauge(
      "solvahana_worker_consecutive_failures",
      "Consecutive failed simulation ticks.",
      current.consecutiveFailures,
    );
    gauge(
      "solvahana_worker_last_success_timestamp_seconds",
      "Last successful simulation tick in Unix seconds or zero before first success.",
      current.lastSuccess ? Date.parse(current.lastSuccess) / 1000 : 0,
    );
    const requests = "solvahana_http_requests_total";
    describe(
      requests,
      "counter",
      "Completed HTTP responses excluding metrics scrapes.",
    );
    for (const [name, stats] of registry) {
      classes.forEach((code, i) =>
        lines.push(
          `${requests}{group="${name}",status="${code}"} ${stats.codes[i]}`,
        ),
      );
    }
    const duration = "solvahana_http_request_duration_seconds";
    describe(
      duration,
      "histogram",
      "HTTP response duration in seconds including transfer time.",
    );
    for (const [name, stats] of registry) {
      bounds.forEach((bound, i) =>
        lines.push(
          `${duration}_bucket{group="${name}",le="${bound === Infinity ? "+Inf" : bound}"} ${stats.buckets[i]}`,
        ),
      );
      lines.push(
        `${duration}_sum{group="${name}"} ${stats.sum}`,
        `${duration}_count{group="${name}"} ${stats.count}`,
      );
    }
    return res
      .type("text/plain; version=0.0.4; charset=utf-8")
      .send(lines.join("\n") + "\n");
  });
}

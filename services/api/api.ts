import { agentBudget, agentStatus, checkAgentBudget } from "./agent.js";
import { policyHistory } from "./agent-policy.js";
import { revisionPage } from "./revisions.js";
import { registerMetrics } from "./metrics.js";
import { prepareExport } from "./export.js";
import { orderPage, queueStatus } from "./operations.js";
import type { WorkerStatus } from "../worker/monitor.js";
import { auditPage } from "./audit.js";
import { cashFlow, orderQuery, paymentRecord, volume } from "./reporting.js";
import { changeLink, discloseLink, checkoutDetails } from "./links.js";
import {
  applyPayout,
  stopInput,
  stopPayout,
  reviewInput,
  revisionInput,
  reviewPayout,
} from "./payouts.js";
import Fastify, { type FastifyRequest } from "fastify";
import rateLimit from "@fastify/rate-limit";
import { randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import { z } from "zod";
import {
  Failure,
  requireThat,
  order,
  uuid,
  hash,
} from "../../packages/core/index.js";
import type { Database, Query } from "./database.js";
type Actor = {
  tenant: string;
  id: string;
  frozen: boolean;
  scopes: string[];
  expires: Date;
  generation: number;
  workspace: string;
};
type Action = (q: Query, a: Actor) => Promise<string>;
const idOf = (r: FastifyRequest) => uuid.parse((r.params as { id: string }).id);
const tokenOf = (r: FastifyRequest) =>
  z
    .string()
    .regex(/^[\w-]{43}$/)
    .parse((r.params as { token: string }).token);
async function credential(
  q: Query,
  r: FastifyRequest,
  scope: string,
  serialize = false,
) {
  const raw = r.headers.authorization?.match(/^Bearer ([\w-]{43})$/)?.[1];
  requireThat(raw, 401, "invalid_credentials");
  const [a] = await q(
    "SELECT c.id,c.tenant,c.scopes,c.expires,c.generation,o.name AS workspace,o.frozen FROM credentials c JOIN organizations o ON o.id=c.tenant WHERE verifier=$1 AND revoked IS NULL AND expires>clock_timestamp()" +
      (serialize || r.method === "POST" ? " FOR UPDATE OF o,c" : ""),
    [hash(raw)],
  );
  requireThat(a, 401, "invalid_credentials");
  requireThat(
    a.scopes.includes(scope) &&
      (!a.scopes.includes("agent:propose") || a.scopes.length === 1),
    403,
    "insufficient_scope",
  );
  return a as Actor;
}
const mutationKey = z.string().regex(/^[\w.-]{8,128}$/);
async function mutate(
  q: Query,
  a: Actor,
  r: FastifyRequest,
  data: unknown,
  action: Action,
) {
  const key = mutationKey.parse(r.headers["idempotency-key"]);
  const fingerprint = hash(JSON.stringify([r.url, data]));
  const [prior] = await q("SELECT * FROM mutations WHERE actor=$1 AND key=$2", [
    a.id,
    key,
  ]);
  if (prior) {
    requireThat(prior.fingerprint === fingerprint, 409, "key_conflict");
    return prior.result as string;
  }
  const id = await action(q, a);
  await q("INSERT INTO mutations VALUES($1,$2,$3,$4)", [
    a.id,
    key,
    fingerprint,
    id,
  ]);
  await q(
    "INSERT INTO audit(tenant,actor,subject,event,correlation_id) VALUES($1,$2,$3,$4,$5)",
    [a.tenant, a.id, id, r.routeOptions.url, r.id],
  );
  return id;
}
async function begin(q: Query, tenant: string, source: string) {
  const id = randomUUID();
  await q("UPDATE orders SET state='Processing' WHERE tenant=$1 AND id=$2", [
    tenant,
    source,
  ]);
  await q("INSERT INTO payments(id,tenant,source) VALUES($1,$2,$3)", [
    id,
    tenant,
    source,
  ]);
  return id;
}
export async function api(
  db: Database,
  linkSecret: string,
  workerStatus: WorkerStatus = () => ({
    state: "starting",
    lastSuccess: null,
    consecutiveFailures: 0,
  }),
  delaySeconds = 30,
  metricsToken?: string,
) {
  const app = Fastify({
    bodyLimit: 8192,
    genReqId: () => randomUUID(),
    requestIdHeader: false,
  });
  await app.register(rateLimit, { max: 120, timeWindow: 60000 });
  app.addHook("onRequest", async (r, res) => {
    res.headers({
      "Cache-Control": "no-store",
      "Referrer-Policy": "no-referrer",
      "X-Content-Type-Options": "nosniff",
      "Content-Security-Policy":
        "default-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'self'",
      "X-Request-ID": r.id,
    });
  });
  app.setErrorHandler((err: any, r, res) => {
    const status =
      err instanceof Failure
        ? err.status
        : err instanceof z.ZodError
          ? 400
          : err.statusCode >= 400 && err.statusCode < 500
            ? err.statusCode
            : 500;
    const code =
      err instanceof Failure
        ? err.code
        : status === 500
          ? "internal_error"
          : status === 429
            ? "rate_limited"
            : "invalid_request";
    res.code(status).send({
      code,
      message: code.replaceAll("_", " "),
      correlationId: r.id,
      retryable: status >= 500 || status === 429,
    });
  });
  if (metricsToken) registerMetrics(app, workerStatus, metricsToken);
  app.setNotFoundHandler(() => {
    throw new Failure(404, "not_found");
  });
  for (const file of ["index.html", "app.js", "style.css", "mark.svg"]) {
    const content = await readFile("apps/dashboard/" + file, "utf8");
    app.get(file === "index.html" ? "/" : "/" + file, (_, res) =>
      res
        .type(
          file.endsWith("js")
            ? "application/javascript"
            : file.endsWith("css")
              ? "text/css"
              : file.endsWith("svg") ? "image/svg+xml" : "text/html",
        )
        .send(content),
    );
  }
  const outcome = (scope: "reports:read" | "agent:propose") => (r: FastifyRequest) =>
    db.tx(async (q) => {
      // Wait behind an in-flight write from this workspace. Absence still cannot
      // exclude an earlier request that has not reached the API yet.
      const actor = await credential(q, r, scope, true);
      const key = mutationKey.parse(r.headers["idempotency-key"]);
      const [row] = await q(
        "SELECT result FROM mutations WHERE actor=$1 AND key=$2",
        [actor.id, key],
      );
      return row
        ? { state: "Committed", id: row.result }
        : { state: "Unknown" };
    });
  app.get("/v1/mutations/status", outcome("reports:read"));
  app.get("/v1/agent/proposals/status", outcome("agent:propose"));
  app.get("/v1/access", async (r) =>
    db.tx(async (q) => {
      const a = await credential(q, r, "reports:read");
      return {
        id: a.id,
        workspace: a.workspace,
        tenant: a.tenant,
        scopes: a.scopes,
        expires: a.expires,
        generation: a.generation,
      };
    }),
  );
  app.get("/health", async () => ({ status: "ok", network: "mock" }));
  app.get("/ready", async (_, reply) => {
    try {
      if (workerStatus().state === "healthy") {
        await db.tx((q) => q("SELECT id FROM orders LIMIT 1"));
        return { status: "ready" };
      }
    } catch {
      /* Probe output must not disclose database details. */
    }
    return reply.code(503).send({ status: "unavailable" });
  });
  function post(
    path: string,
    scope: string,
    schema: z.ZodType,
    fn: (q: Query, a: Actor, r: FastifyRequest, data: any) => Promise<string>,
    revealLink = false,
  ) {
    app.post(path, async (r) =>
      db.tx(async (q) => {
        const a = await credential(q, r, scope);
        const data = schema.parse(r.body === undefined ? {} : r.body);
        const id = await mutate(q, a, r, data, () => fn(q, a, r, data));
        return revealLink
          ? discloseLink(q, linkSecret, a.tenant, idOf(r), id)
          : { id };
      }),
    );
  }
  const empty = z.strictObject({});
  function createOrder(kind: "invoice" | "payout", agent = false) {
    return async (
      q: Query,
      a: Actor,
      _r: FastifyRequest,
      d: z.output<typeof order>,
    ) => {
      requireThat(!a.frozen, 403, "frozen");
      requireThat(Date.parse(d.expiry) > Date.now(), 400, "expired");
      if (agent) await checkAgentBudget(q, a.tenant, d.amount);
      const id = randomUUID();
      const rows = await q(
        "INSERT INTO orders(id,tenant,creator,kind,reference,mint,amount,recipient,description,expiry) VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10) ON CONFLICT DO NOTHING RETURNING id",
        [
          id,
          a.tenant,
          a.id,
          kind,
          d.reference,
          d.mint,
          d.amount,
          d.recipient,
          d.description,
          d.expiry,
        ],
      );
      requireThat(rows.length, 409, "duplicate_reference");
      return id;
    };
  }
  post(
    "/v1/agent/payouts",
    "agent:propose",
    order,
    createOrder("payout", true),
  );
  app.get("/v1/agent/budget", async (r) =>
    db.tx(async (q) => {
      const a = await credential(q, r, "agent:propose");
      return agentBudget(q, a.tenant);
    }),
  );
  app.get("/v1/agent/payouts/:id", async (r) =>
    db.tx(async (q) => {
      const a = await credential(q, r, "agent:propose");
      return agentStatus(q, a.tenant, a.id, idOf(r));
    }),
  );
  for (const kind of ["invoice", "payout"] as const) {
    const path = "/v1/" + kind + "s";
    post(path, kind + "s:write", order, createOrder(kind));

    app.get(path + "/:id", async (r) =>
      db.tx(async (q) => {
        const a = await credential(
          q,
          r,
          kind === "invoice" ? "invoices:read" : "reports:read",
        );
        if (kind === "payout")
          return (await reviewPayout(q, a.tenant, idOf(r))).details;
        const [row] = await q(
          orderQuery(a.scopes) + " AND o.id=$2 AND o.kind=$3",
          [a.tenant, idOf(r), kind],
        );
        requireThat(row, 404, "not_found");
        return row;
      }),
    );
  }
  app.get("/v1/payouts/:id/revisions", async (r) =>
    db.tx(async (q) => {
      const actor = await credential(q, r, "reports:read");
      return revisionPage(q, actor.tenant, idOf(r), r.query);
    }),
  );
  const links = "/v1/invoices/:id/payment-requests";
  post(
    links,
    "invoices:write",
    empty,
    (q, a, r) => changeLink(q, linkSecret, a, idOf(r), "issue"),
    true,
  );
  for (const action of ["recover", "rotate", "revoke"] as const) {
    post(
      links + "/:linkId/" + action,
      "invoices:write",
      empty,
      (q, a, r) => {
        const linkId = uuid.parse((r.params as { linkId: string }).linkId);
        return changeLink(q, linkSecret, a, idOf(r), action, linkId);
      },
      action !== "revoke",
    );
  }
  post("/v1/invoices/:id/cancel", "invoices:write", empty, async (q, a, r) => {
    const id = idOf(r);
    const rows = await q(
      "UPDATE orders SET state='Cancelled' WHERE tenant=$1 AND id=$2 AND kind='invoice' AND state IN ('Draft','Open') RETURNING id",
      [a.tenant, id],
    );
    requireThat(rows.length, 409, "unavailable");
    await q(
      "UPDATE links SET revoked=now() WHERE tenant=$1 AND invoice=$2 AND revoked IS NULL",
      [a.tenant, id],
    );
    return id;
  });
  const lookup = (q: Query, r: FastifyRequest) =>
    checkoutDetails(q, tokenOf(r), r.method === "POST");
  app.get("/checkout/:token", async (r) =>
    db.tx(async (q) => {
      const {
        amount,
        mint,
        recipient,
        expiry,
        state,
        frozen,
        serverTime,
        submittedAt,
        completedAt,
      } = await lookup(q, r);
      return {
        network: "mock",
        amount,
        mint,
        recipient,
        expiry,
        state,
        frozen,
        serverTime,
        delaySeconds,
        submittedAt:
          state === "Processing" || state === "Simulated" ? submittedAt : null,
        completedAt: state === "Simulated" ? completedAt : null,
        tokenFee: "0",
        lamports: "0",
        total: amount,
      };
    }),
  );
  app.post("/checkout/:token/payments", async (r) =>
    db.tx(async (q) => {
      const row = await lookup(q, r);
      const data = z.strictObject({ simulate: z.literal(true) }).parse(r.body);
      const id = await mutate(q, row as Actor, r, data, async () => {
        requireThat(!row.frozen && row.state === "Open", 409, "unavailable");
        return begin(q, row.tenant, row.invoice);
      });
      return { id, network: "mock" };
    }),
  );
  post(
    "/v1/organization/freeze",
    "freeze",
    z.strictObject({ frozen: z.boolean() }),
    async (q, a, r, d) => {
      await q("UPDATE organizations SET frozen=$1 WHERE id=$2", [
        d.frozen,
        a.tenant,
      ]);
      return a.tenant;
    },
  );
  for (const action of ["reject", "withdraw"] as const) {
    post(
      "/v1/payouts/:id/" + action,
      action === "reject" ? "payouts:approve" : "payouts:write",
      stopInput,
      async (q, a, r, data) => {
        const id = idOf(r);
        await stopPayout(q, a, id, action, data);
        return id;
      },
    );
  }
  for (const action of ["revise", "approve", "prepare"]) {
    post(
      "/v1/payouts/:id/" + action,
      action === "revise" ? "payouts:write" : "payouts:" + action,
      action === "revise" ? revisionInput : reviewInput,
      async (q, a, r, data) => {
        const id = idOf(r);
        await applyPayout(q, a, id, action, data);
        return action === "prepare" ? begin(q, a.tenant, id) : id;
      },
    );
  }
  app.get("/v1/payments/:id", async (r) =>
    db.tx(async (q) => {
      const a = await credential(q, r, "payments:read");
      return paymentRecord(q, a.tenant, idOf(r));
    }),
  );
  app.get("/v1/reports/export", async (r, res) => {
    const controller = new AbortController();
    const cancel = () => {
      if (!res.raw.writableFinished) controller.abort();
    };
    res.raw.once("close", cancel);
    try {
      const { stream, filename, summary, size } = await prepareExport(
        db,
        async (q) => (await credential(q, r, "reports:read")).tenant,
        r.query,
        controller.signal,
      );
      res
        .type("text/csv; charset=utf-8")
        .header("Content-Length", size)
        .header("X-Export-Summary", JSON.stringify(summary))
        .header(
          "Content-Disposition",
          'attachment; filename="' + filename + '"',
        );
      return await res.send(stream);
    } finally {
      res.raw.off("close", cancel);
    }
  });
  app.get("/v1/reports/agent-policies", async (r) =>
    db.tx(async (q) => {
      const a = await credential(q, r, "reports:read");
      return policyHistory(q, a.tenant, r.query);
    }),
  );
  for (const name of ["orders", "volume", "audit", "operations", "cash-flow"]) {
    app.get("/v1/reports/" + name, async (r, res) =>
      db.tx(async (q) => {
        const a = await credential(q, r, "reports:read");
        if (name === "audit") {
          const { rows, next } = await auditPage(q, a.tenant, r.query);
          if (next) res.header("X-Next-Cursor", next);
          return rows;
        }
        if (name === "operations") {
          const queue = await queueStatus(q, a.tenant, delaySeconds);
          return {
            worker: workerStatus(),
            queue,
            agentBudget: await agentBudget(q, a.tenant),
          };
        }
        if (name === "cash-flow") {
          z.strictObject({}).parse(r.query);
          return cashFlow(q, a.tenant);
        }
        if (name === "volume") return volume(q, a.tenant, r.query);
        return {
          ...(await orderPage(q, a, r.query, delaySeconds)),
          frozen: a.frozen,
          scopes: a.scopes,
        };
      }),
    );
  }
  return app;
}

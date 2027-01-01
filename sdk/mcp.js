#!/usr/bin/env node
import {
  SolVahanaError,
  createAgent,
  proposalFields,
  statusFields,
  createReports,
  auditFields,
  cashFlowFields,
  volumeFields,
  orderFields,
} from "./index.js";
import { once } from "node:events";
import { readFileSync } from "node:fs";

const { version } = JSON.parse(
  readFileSync(new URL("./package.json", import.meta.url), "utf8"),
);
const agent = process.argv[2] === "--agent";
const tools = agent
  ? [
      {
        name: "propose",
        description:
          "Create a simulation draft for mock-merchant in atomic MOCK_USD units. Requires independent review. Reuse the same idempotencyKey and inputs on retry.",
        inputSchema: {
          type: "object",
          properties: proposalFields,
          required: ["reference", "amount", "expiry", "idempotencyKey"],
          additionalProperties: false,
        },
        annotations: {
          readOnlyHint: false,
          destructiveHint: false,
          idempotentHint: true,
          openWorldHint: false,
        },
      },
      {
        name: "budget",
        description:
          "Check shared simulation draft capacity in atomic MOCK_USD. This read does not reserve capacity.",
        inputSchema: {
          type: "object",
          properties: {},
          additionalProperties: false,
        },
        annotations: { readOnlyHint: true, openWorldHint: false },
      },
      {
        name: "status",
        description:
          "Read the current state of a draft created by this agent key.",
        inputSchema: {
          type: "object",
          properties: statusFields,
          required: ["id"],
          additionalProperties: false,
        },
        annotations: { readOnlyHint: true, openWorldHint: false },
      },
      {
        name: "outcome",
        description:
          "Recover a draft ID using the original idempotencyKey. Unknown may mean a request is still in flight. Never retry with a new key.",
        inputSchema: {
          type: "object",
          properties: { idempotencyKey: proposalFields.idempotencyKey },
          required: ["idempotencyKey"],
          additionalProperties: false,
        },
        annotations: { readOnlyHint: true, openWorldHint: false },
      },
    ]
  : [
      [
        "orders",
        "Find simulated orders by reference or queue. Pass next as before for the following page.",
        orderFields,
      ],
      [
        "volume",
        "Inspect simulated totals by type, status or UTC order creation dates. Supply both dates or neither.",
        volumeFields,
      ],
      [
        "operations",
        "Inspect simulation worker health and workspace queue depth.",
        {},
      ],
      [
        "policies",
        "Inspect workspace agent proposal policy changes, newest first. Pass next as before.",
        {
          before: { type: "integer", minimum: 1, maximum: 2147483647 },
          limit: { type: "integer", minimum: 1, maximum: 50, default: 10 },
        },
      ],
      [
        "audit",
        "Read workspace history newest first. Filter by orderId or correlationId. Keep filters and pass next as before for older events.",
        auditFields,
      ],
      [
        "cashFlow",
        "Read completed simulations for the last 7 or 30 UTC days including today. Incoming, outgoing and signed net totals are atomic MOCK_USD strings. Dates track completion.",
        cashFlowFields,
      ],
    ].map(([name, description, properties]) => ({
      name,
      description,
      inputSchema: { type: "object", properties, additionalProperties: false },
      annotations: { readOnlyHint: true, openWorldHint: false },
    }));

let phase = "new";
const object = (v) => v !== null && typeof v === "object" && !Array.isArray(v);
async function handle(raw, client) {
  let msg;
  try {
    msg = JSON.parse(raw);
  } catch {
    return failure(null, -32700, "Parse error");
  }
  if (!object(msg) || msg.jsonrpc !== "2.0" || typeof msg.method !== "string")
    return failure(null, -32600, "Invalid request");
  const { id, method, params } = msg;
  if (id === undefined) {
    if (method === "notifications/initialized" && phase === "initializing")
      phase = "ready";
    return;
  }
  if (typeof id !== "string" && !Number.isSafeInteger(id))
    return failure(null, -32600, "Invalid request");
  const ok = (result) => ({ jsonrpc: "2.0", id, result });
  if (method === "ping") return ok({});
  if (method === "initialize" && phase === "new") {
    if (
      typeof params?.protocolVersion !== "string" ||
      !object(params.capabilities) ||
      !object(params.clientInfo)
    )
      return failure(id, -32602, "Invalid initialization");
    phase = "initializing";
    return ok({
      protocolVersion: "2025-06-18",
      capabilities: { tools: {} },
      serverInfo: {
        name: agent ? "solvahana-agent" : "solvahana-reports",
        version,
      },
    });
  }
  if (phase !== "ready") return failure(id, -32002, "Initialize first");
  if (method === "tools/list") return ok({ tools });
  if (method !== "tools/call") return failure(id, -32601, "Method not found");
  const tool = tools.find((t) => t.name === params?.name);
  const args = params?.arguments === undefined ? {} : params.arguments;
  if (
    !tool ||
    !object(args) ||
    tool.inputSchema.required?.some((k) => !Object.hasOwn(args, k)) ||
    Object.keys(args).some(
      (k) => !Object.hasOwn(tool.inputSchema.properties, k),
    )
  )
    return failure(id, -32602, "Invalid tool or arguments");
  try {
    const report = await client[tool.name](args);
    return ok({
      content: [{ type: "text", text: JSON.stringify(report) }],
      structuredContent: report,
    });
  } catch (error) {
    if (error instanceof SolVahanaError) {
      const { code, status, attempts, retryable, retryAfterMs, correlationId } =
        error;
      const detail = {
        code,
        status,
        attempts,
        retryable,
        retryAfterMs,
        correlationId,
      };
      return ok({
        isError: true,
        content: [{ type: "text", text: JSON.stringify(detail) }],
      });
    }
    return ok({
      isError: true,
      content: [
        {
          type: "text",
          text: agent
            ? "Check agent access, inputs and budget. Retry only with identical inputs and idempotency key."
            : "Unable to read report. Check filters, service and auditor-only access.",
        },
      ],
    });
  }
}
function failure(id, code, message) {
  return { jsonrpc: "2.0", id, error: { code, message } };
}

async function serve() {
  if (process.argv.length !== (agent ? 3 : 2)) throw Error("Invalid arguments");
  const client = (agent ? createAgent : createReports)({
    key: agent
      ? process.env.SOLVAHANA_AGENT_KEY
      : process.env.SOLVAHANA_AUDITOR_KEY,
    port: Number(process.env.SOLVAHANA_PORT ?? 3400),
  });
  let line = "",
    overflow = false;
  process.stdin.setEncoding("utf8");
  for await (const chunk of process.stdin) {
    const parts = chunk.split("\n");
    for (let i = 0; i < parts.length; i++) {
      if (line.length + parts[i].length > 65536) overflow = true;
      if (!overflow) line += parts[i];
      if (i === parts.length - 1) break;
      const response = overflow
        ? failure(null, -32600, "Request too large")
        : await handle(line, client);
      line = "";
      overflow = false;
      if (response && !process.stdout.write(JSON.stringify(response) + "\n"))
        await once(process.stdout, "drain");
    }
  }
}
serve().catch(() => {
  console.error("Server stopped. Check arguments, credential and local port.");
  process.exitCode = 1;
});

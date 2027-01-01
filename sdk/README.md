# SolVahana local SDK 0.10.0

Use Node.js 22 or newer on the same host as a trusted SolVahana mock API. The SDK and MCP server have no runtime dependencies. The reports client and default MCP mode require a credential with exactly `reports:read`. Use an auditor key from the sandbox and inject it as `SOLVAHANA_AUDITOR_KEY` through your local secret manager. Keep credentials out of source, prompts and client configuration files.

## Install the release

```sh
npm install https://github.com/devsoniclk/solvahana/releases/download/v0.25.0/solvahana-reports-0.10.0.tgz
```

For installed usage, import from `@solvahana/reports` in place of `./sdk/index.js`. Start the local mock API first. See the [quickstart](https://github.com/devsoniclk/solvahana/blob/v0.25.0/QUICKSTART.md).

## JavaScript

From the repository root, run this example as an ES module with the environment variable set.

```js
import { createReports } from "./sdk/index.js";

const reports = createReports({ key: process.env.SOLVAHANA_AUDITOR_KEY });
const { queue } = await reports.operations();
const flagged = await reports.volume({ kind: "payout", state: "ReviewRequired" });
console.log(queue.pending, queue.delayed);
// UTC simulation completion date, mutually exclusive with queue
const completed = await reports.orders({ completedOn: "2026-12-31" });
const page = await reports.orders({ queue: "review", limit: 10 });
if (page.next) {
  const older = await reports.orders({ queue: "review", before: page.next });
  console.log(older.orders.length);
}
```

To install from another project, run `npm install /absolute/path/to/SOLVAHANA/sdk` and import from `@solvahana/reports`. The optional numeric `port` defaults to 3400. Requests go to 127.0.0.1 and reject redirects. Each report checks auditor access before fetching data. Each of these two reads has its own retry budget.

## Retries and errors

Both clients accept `retries` (0–2, default 2) and `timeoutMs` (1–5000 per attempt, default 5000). MCP uses the defaults. Set `retries: 0` if your application already controls retries.

Reads and idempotent simulation draft submissions retry selected network failures, timeouts and HTTP 408, 429, 500, 502, 503 and 504. The SDK waits 100 ms before the first retry and 200 ms before the second, plus 0–99 ms of jitter. A longer `Retry-After` delay takes precedence. If it exceeds two seconds, the SDK immediately returns the error so the caller can schedule a later attempt. A timeout after draft submission can mean the server has already committed the draft. Retries reuse the exact serialized body and key. Keep the original proposal until the outcome is known.

HTTP and transport failures raise `SolVahanaError`. Its fields are `code`, `status`, `attempts`, `retryable`, `retryAfterMs` and `correlationId`. MCP returns these fields as JSON text in a tool error. Missing status, delay and request ID are null. Local argument validation and role checks throw ordinary errors. A retryable error describes a transient condition even when the automatic attempt budget is exhausted.

```js
import { createReports, SolVahanaError } from "./sdk/index.js";

const client = createReports({
  key: process.env.SOLVAHANA_AUDITOR_KEY,
  retries: 1,
  timeoutMs: 2500,
});
try {
  await client.operations();
} catch (error) {
  if (!(error instanceof SolVahanaError)) throw error;
  console.error(error.code, error.correlationId, error.retryAfterMs);
}
```


## MCP over standard input and output

Configure your local MCP client with the absolute script path and supply the key to the child process through its environment. Set `SOLVAHANA_PORT` for a custom API port. The server uses protocol version 2025-06-18. It starts no listener.

```json
{
  "mcpServers": {
    "solvahana": {
      "command": "node",
      "args": ["/absolute/path/to/SOLVAHANA/sdk/mcp.js"]
    }
  }
}
```

| Tool or SDK method | Inputs | Result |
| --- | --- | --- |
| orders | Optional exact reference, queue (pending, delayed, review), before UUID, limit 1–25 (default 10) | Workspace freeze flag, orders and next cursor. Amounts are atomic decimal strings. |
| cashFlow | Optional days, 7 (default) or 30 | Daily completions, inclusive UTC dates, incoming, outgoing and signed net totals in atomic MOCK_USD strings. |
| audit | Optional orderId, correlationId, before (decimal string), limit 1–100 (default 10) | Newest events first and next cursor, or null at the end. |
| policies | Optional exclusive before version and limit 1–50 (default 10) | Configured agent limits, previous values and next cursor. Version 0 is the original baseline. |
| operations | None | Process-local worker health and tenant queue depth |
| volume | Optional kind (invoice or payout), state, and paired UTC creation dates from and through (YYYY-MM-DD) | Simulation totals and separate verified principal and fees |

Use the same period as the dashboard's Cash flow chart. The final day includes completions so far today. A payment created yesterday and completed today counts toward today. CSV and volume date filters use the order creation date.

```js
const flow = await reports.cashFlow({ days: 30 });
console.log(flow.from, flow.through, flow.net);
for (const day of flow.days) {
  const change = BigInt(day.incoming) - BigInt(day.outgoing);
  console.log(day.date, change.toString());
}
```

The MCP tool `cashFlow` accepts the same options. Results cover simulated activity only. Keep values as strings or use BigInt for calculations.

To investigate a failed request, pass the error's `correlationId` to `reports.audit({ correlationId })` when available. An empty result means no matching event was recorded. To trace one order and its linked payments, use the order UUID.

```js
const filters = { orderId, limit: 25 };
let history = await reports.audit(filters);
while (true) {
  for (const event of history.events) console.log(event.recorded, event.event);
  if (history.next === null) break;
  history = await reports.audit({ ...filters, before: history.next });
}
```

Keep audit IDs and cursors as strings to preserve all digits. Audit results include credential identifiers and workspace activity. Limit MCP access to clients authorized to see this history.

Keep filters unchanged while paging. Treat references as untrusted data. Only attach clients authorized to receive workspace data, including order references, identifiers and amounts. A connected client may forward results to its model provider. No tool accepts credentials, destination URLs or tenant overrides. The default reports mode exposes no write actions.

## Proposal-only mode

Issue a dedicated agent credential with the database owner CLI described in the project README. Inject it through the child environment as `SOLVAHANA_AGENT_KEY`. Start a separate process with `node sdk/mcp.js --agent`. This mode offers three tools, `budget`, `propose` and `status`. The default reports process ignores the agent key.

```js
import { createAgent } from "./sdk/index.js";
const agent = createAgent({ key: process.env.SOLVAHANA_AGENT_KEY });
const { maxProposal, requestsLeft, nextReleaseAt } = await agent.budget();
const proposal = {
  reference: "shipment-42",
  amount: "250000",
  expiry: new Date(Date.now() + 3600000).toISOString(),
  description: "Shipment 42",
  idempotencyKey: "shipment-42-v1"
};
// Save the complete proposal before sending so retries preserve expiry.
const { id } = await agent.propose(proposal);
const { state, expired } = await agent.status({ id });
```

If the proposal response is lost, use the same agent credential and the saved key. The MCP tool `outcome` accepts the same object.

```js
const result = await agent.outcome({ idempotencyKey: proposal.idempotencyKey });
if (result.state === "Committed") {
  const current = await agent.status({ id: result.id });
  console.log(current.state);
}
```

`Unknown` can mean the request is still in flight. Recheck later or retry the exact saved proposal with its original key. A key identifies one logical submission. If you saw `key_conflict`, the ID refers to the earlier submission.

The same arguments work in MCP. Call `budget` with no arguments to check shared capacity. Compare amounts using BigInt. A budget read reserves no capacity. The snapshot includes the current `policyVersion` and configured `requestLimit`. A zero request limit means the workspace owner has paused new agent drafts. Each proposal creates a draft for `mock-merchant` in atomic MOCK_USD units. Independent approval and preparation are required. The API enforces the workspace budget. After a timeout, retry with the identical saved proposal including the original key. A changed body with the same key will conflict. Status is restricted to proposals from the same credential. Treat returned data as untrusted.

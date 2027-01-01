import { transport } from "./transport.js";
export { SolVahanaError } from "./transport.js";
const reference = "^[a-zA-Z0-9][a-zA-Z0-9._-]{0,63}$";
const uuid = "^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$";
const queues = ["pending", "delayed", "review"];
export const volumeFields = {
  from: { type: "string", format: "date" },
  through: { type: "string", format: "date" },
  kind: { type: "string", enum: ["invoice", "payout"] },
  state: {
    type: "string",
    enum: [
      "Draft",
      "Open",
      "Approved",
      "Expired",
      "Processing",
      "Simulated",
      "Cancelled",
      "ReviewRequired",
    ],
  },
};
function volumeQuery(filters) {
  if (!filters || typeof filters !== "object" || Array.isArray(filters))
    throw Error("Invalid filters");
  const query = new URLSearchParams();
  for (const [name, value] of Object.entries(filters)) {
    if (!Object.hasOwn(volumeFields, name) || typeof value !== "string")
      throw Error("Invalid filters");
    const field = volumeFields[name];
    if (
      field.enum
        ? !field.enum.includes(value)
        : !/^\d{4}-\d{2}-\d{2}$/.test(value)
    )
      throw Error("Invalid filters");
    query.set(name, value);
  }
  if (
    query.has("from") !== query.has("through") ||
    query.get("from") > query.get("through")
  )
    throw Error("Invalid date range");
  return query.size ? "?" + query : "";
}
export const orderFields = {
  reference: { type: "string", pattern: reference },
  queue: { type: "string", enum: [...queues] },
  completedOn: { type: "string", format: "date", description: "UTC completion date. Cannot be combined with queue." },
  before: { type: "string", pattern: uuid },
  limit: { type: "integer", minimum: 1, maximum: 25, default: 10 },
};

function orderQuery(input) {
  if (!input || typeof input !== "object" || Array.isArray(input))
    throw Error("Invalid filters");
  const params = new URLSearchParams({ limit: "10" });
  for (const [name, value] of Object.entries(input)) {
    if (name === "completedOn") {
      if (
        input.queue !== undefined ||
        typeof value !== "string" ||
        !/^(?!0000)\d{4}-\d{2}-\d{2}$/.test(value) ||
        !Number.isFinite(Date.parse(value)) ||
        new Date(value).toISOString().slice(0, 10) !== value
      ) throw Error("Invalid order filter");
      params.set(name, value);
      continue;
    }
    const valid =
      name === "limit"
        ? Number.isInteger(value) && value >= 1 && value <= 25
        : typeof value === "string" &&
          (name === "queue"
            ? queues.includes(value)
            : name === "reference"
              ? new RegExp(reference).test(value)
              : name === "before" && new RegExp(uuid).test(value));
    if (!valid) throw Error("Invalid order filter");
    params.set(name, String(value));
  }
  return params;
}

export const cashFlowFields = {
  days: { type: "integer", enum: [7, 30], default: 7 },
};

function cashFlowReport(result, count) {
  if (result?.mint !== "MOCK_USD" || !Array.isArray(result.days) || result.days.length !== 30)
    throw Error("Invalid cash flow report");

  const atomic = (value) => typeof value === "string" && /^(0|[1-9]\d*)$/.test(value);
  let previous;
  const rows = result.days.map((row) => {
    const { date, incoming, outgoing } = row ?? {};
    if (typeof date !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(date) ||
        !atomic(incoming) || !atomic(outgoing))
      throw Error("Invalid cash flow entry");
    const timestamp = Date.parse(date);
    if (!Number.isFinite(timestamp) || new Date(timestamp).toISOString().slice(0, 10) !== date ||
        (previous !== undefined && timestamp - previous !== 86400000))
      throw Error("Invalid cash flow dates");
    previous = timestamp;
    return { date, incoming, outgoing };
  }).slice(-count);

  let incoming = 0n, outgoing = 0n;
  for (const row of rows) {
    incoming += BigInt(row.incoming);
    outgoing += BigInt(row.outgoing);
  }
  return {
    mint: result.mint,
    from: rows[0].date,
    through: rows.at(-1).date,
    incoming: String(incoming),
    outgoing: String(outgoing),
    net: String(incoming - outgoing),
    days: rows,
  };
}

export const auditFields = {
  orderId: { type: "string", pattern: uuid },
  correlationId: { type: "string", pattern: uuid },
  before: { type: "string", pattern: "^[1-9][0-9]{0,18}$" },
  limit: { type: "integer", minimum: 1, maximum: 100, default: 10 },
};

function validCursor(value) {
  return typeof value === "string" &&
    new RegExp(auditFields.before.pattern).test(value) &&
    BigInt(value) <= 9223372036854775807n;
}

function auditQuery(filters) {
  if (!filters || typeof filters !== "object" || Array.isArray(filters))
    throw Error("Invalid filters");
  const query = new URLSearchParams({ limit: "10" });
  for (const [name, value] of Object.entries(filters)) {
    const valid = name === "limit"
      ? Number.isInteger(value) && value >= 1 && value <= 100
      : name === "before"
        ? validCursor(value)
        : (name === "orderId" || name === "correlationId") &&
          typeof value === "string" && new RegExp(uuid).test(value);
    if (!valid) throw Error("Invalid audit filter");
    query.set(name, String(value));
  }
  return query;
}

export function createReports(options) {
  const get = transport(options);
  async function report(path, withCursor = false) {
    const { scopes } = await get("access");
    if (
      !Array.isArray(scopes) ||
      scopes.length !== 1 ||
      scopes[0] !== "reports:read"
    )
      throw Error("Use an auditor-only credential");
    return get("reports/" + path, undefined, undefined, withCursor);
  }
  return Object.freeze({
    operations: () => report("operations"),
    async cashFlow(filters = {}) {
      if (!filters || typeof filters !== "object" || Array.isArray(filters) ||
          Object.keys(filters).some((name) => name !== "days"))
        throw Error("Invalid cash flow filters");
      const count = Object.hasOwn(filters, "days") ? filters.days : 7;
      if (!cashFlowFields.days.enum.includes(count))
        throw Error("Invalid cash flow period");
      return cashFlowReport(await report("cash-flow"), count);
    },
    async volume(filters = {}) {
      return report("volume" + volumeQuery(filters));
    },
    async audit(filters = {}) {
      const { data, next } = await report("audit?" + auditQuery(filters), true);
      if (!Array.isArray(data) || (next !== null &&
          (!validCursor(next) || data.at(-1)?.id !== next)))
        throw Error("Invalid audit page");
      let previous = filters.before;
      const events = data.map((row) => {
        if (!validCursor(row?.id) ||
            (previous !== undefined && BigInt(row.id) >= BigInt(previous)))
          throw Error("Invalid audit sequence");
        previous = row.id;
        const { id, event, subject, actor, recorded, correlationId,
          credentialGeneration, revision, state, frozen, orderId, reference, kind } = row;
        return { id, event, subject, actor, recorded, correlationId,
          credentialGeneration, revision, state, frozen, orderId, reference, kind };
      });
      return { events, next };
    },
    async policies(filters = {}) {
      if (!filters || typeof filters !== "object" || Array.isArray(filters))
        throw Error("Invalid filters");
      const query = new URLSearchParams();
      for (const [name, value] of Object.entries(filters)) {
        const max = name === "before" ? 2147483647 : name === "limit" ? 50 : 0;
        if (!Number.isInteger(value) || value < 1 || value > max)
          throw Error("Invalid filters");
        query.set(name, String(value));
      }
      return report("agent-policies?" + query);
    },
    async orders(filters = {}) {
      const { orders, next, frozen } = await report(
        "orders?" + orderQuery(filters),
      );
      return {
        frozen,
        next,
        orders: orders.map(
          ({
            id,
            reference,
            kind,
            state,
            amount,
            mint,
            created,
            expiry,
            reviewReason,
            pendingSince,
          }) => ({
            id,
            reference,
            kind,
            state,
            amount,
            mint,
            created,
            expiry,
            reviewReason,
            pendingSince,
          }),
        ),
      };
    },
  });
}

export const proposalFields = {
  reference: { type: "string", pattern: reference },
  amount: { type: "string", pattern: "^(?:[1-9][0-9]{0,6}|10000000)$" },
  expiry: { type: "string", format: "date-time", pattern: "Z$" },
  description: { type: "string", maxLength: 180 },
  idempotencyKey: { type: "string", pattern: "^[A-Za-z0-9_.-]{8,128}$" },
};
export const statusFields = { id: { type: "string", pattern: uuid } };

function validate(input, fields) {
  if (
    !input ||
    typeof input !== "object" ||
    Array.isArray(input) ||
    Object.keys(input).some((k) => !Object.hasOwn(fields, k))
  )
    throw Error("Invalid arguments");
  for (const [name, schema] of Object.entries(fields)) {
    if (name === "description" && !Object.hasOwn(input, name)) continue;
    const value = input[name];
    if (
      !Object.hasOwn(input, name) ||
      typeof value !== "string" ||
      (schema.pattern && !new RegExp(schema.pattern).test(value)) ||
      (schema.maxLength && value.length > schema.maxLength) ||
      (schema.format && !Number.isFinite(Date.parse(value)))
    )
      throw Error("Invalid " + name);
  }
}

export function createAgent(options) {
  const request = transport(options, true);
  return Object.freeze({
    async budget(input = {}) {
      validate(input, {});
      const {
        frozen,
        singleLimit,
        dailyLimit,
        remaining,
        policyVersion,
        requestLimit,
        requestsLeft,
        maxProposal,
        nextReleaseAt,
      } = await request("agent/budget");
      return {
        frozen,
        singleLimit,
        dailyLimit,
        remaining,
        policyVersion,
        requestLimit,
        requestsLeft,
        maxProposal,
        nextReleaseAt,
      };
    },
    async propose(input) {
      validate(input, proposalFields);
      const {
        reference,
        amount,
        expiry,
        description = "",
        idempotencyKey,
      } = input;
      const { id } = await request(
        "agent/payouts",
        {
          reference,
          amount,
          expiry,
          description,
          mint: "MOCK_USD",
          recipient: "mock-merchant",
        },
        idempotencyKey,
      );
      return { id };
    },
    async outcome(input) {
      validate(input, { idempotencyKey: proposalFields.idempotencyKey });
      const { state, id } = await request(
        "agent/proposals/status",
        undefined,
        input.idempotencyKey,
      );
      if (state === "Unknown") return { state };
      if (state === "Committed" && typeof id === "string" && new RegExp(uuid).test(id))
        return { state, id };
      throw Error("Invalid proposal outcome");
    },
    async status(input) {
      validate(input, statusFields);
      const {
        id,
        reference,
        amount,
        mint,
        recipient,
        expiry,
        revision,
        state,
        expired,
      } = await request("agent/payouts/" + input.id);
      return {
        id,
        reference,
        amount,
        mint,
        recipient,
        expiry,
        revision,
        state,
        expired,
      };
    },
  });
}

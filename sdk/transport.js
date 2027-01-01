import { setTimeout as sleep } from "node:timers/promises";

const temporary = new Set([408, 429, 500, 502, 503, 504]);
const network = new Set([
  "ECONNREFUSED",
  "ECONNRESET",
  "EPIPE",
  "ETIMEDOUT",
  "UND_ERR_SOCKET",
  "UND_ERR_CONNECT_TIMEOUT",
  "UND_ERR_HEADERS_TIMEOUT",
  "UND_ERR_BODY_TIMEOUT",
]);
const codes = new Set([
  "agent_budget_exceeded",
  "agent_limit_exceeded",
  "duplicate_reference",
  "expired",
  "frozen",
  "insufficient_scope",
  "invalid_credentials",
  "invalid_request",
  "key_conflict",
  "not_found",
  "rate_limited",
  "internal_error",
]);

export class SolVahanaError extends Error {
  constructor(
    code,
    {
      status = null,
      attempts,
      retryable = false,
      retryAfterMs = null,
      correlationId = null,
    },
  ) {
    super(code.replaceAll("_", " "));
    this.name = "SolVahanaError";
    Object.assign(this, {
      code,
      status,
      attempts,
      retryable,
      retryAfterMs,
      correlationId,
    });
  }
}

function retryDelay(header) {
  if (!header) return null;
  if (/^\d+$/.test(header))
    return Math.min(Number.MAX_SAFE_INTEGER, Number(header) * 1000);
  const date = Date.parse(header);
  return Number.isFinite(date) ? Math.max(0, date - Date.now()) : null;
}

async function failure(response, attempts) {
  const status = response.status;
  const id = response.headers.get("x-request-id");
  const correlationId = /^[a-f\d]{8}-(?:[a-f\d]{4}-){3}[a-f\d]{12}$/i.test(
    id ?? "",
  )
    ? id
    : null;
  let code =
    status >= 300 && status < 400
      ? "redirect_refused"
      : status === 429
        ? "rate_limited"
        : "http_error";
  // Only expose known API codes. Never forward raw server messages to MCP.
  if (response.headers.get("content-type")?.startsWith("application/json")) {
    const data = await response.json().catch(() => null);
    if (codes.has(data?.code)) code = data.code;
  } else await response.body?.cancel().catch(() => {});
  return new SolVahanaError(code, {
    status,
    attempts,
    correlationId,
    retryable: temporary.has(status),
    retryAfterMs: retryDelay(response.headers.get("retry-after")),
  });
}

export function transport(
  { key, port = 3400, retries = 2, timeoutMs = 5000 } = {},
  agent = false,
) {
  if (!Number.isInteger(port) || port < 1 || port > 65535)
    throw Error("Invalid port");
  if (typeof key !== "string" || !/^\S+$/.test(key))
    throw Error(agent ? "Agent key required" : "Auditor key required");
  if (!Number.isInteger(retries) || retries < 0 || retries > 2)
    throw Error("Invalid retries");
  if (!Number.isInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > 5000)
    throw Error("Invalid timeout");
  return async function request(path, body, idem, withCursor = false) {
    const url = "http://127.0.0.1:" + port + "/v1/" + path;
    // Serialize exactly once. Only the idempotent draft endpoint can replay a POST.
    const replayable =
      !body || (agent && path === "agent/payouts" && Boolean(idem));
    const options = {
      method: body ? "POST" : "GET",
      headers: {
        authorization: "Bearer " + key,
        ...(body ? { "content-type": "application/json" } : {}),
        ...(idem ? { "idempotency-key": idem } : {}),
      },
      body: body ? JSON.stringify(body) : undefined,
      redirect: "manual",
    };
    for (let attempts = 1; ; attempts++) {
      const signal = AbortSignal.timeout(timeoutMs);
      let error;
      try {
        const response = await fetch(url, { ...options, signal });
        if (response.ok) {
          const data = await response.json();
          return withCursor
            ? { data, next: response.headers.get("x-next-cursor") }
            : data;
        }
        error = await failure(response, attempts);
      } catch (cause) {
        const timedOut = signal.aborted;
        const transient = timedOut || network.has(cause?.cause?.code);
        error = new SolVahanaError(
          timedOut
            ? "timeout"
            : transient
              ? "network_error"
              : "invalid_response",
          { attempts, retryable: transient },
        );
      }
      if (
        !replayable ||
        !error.retryable ||
        attempts > retries ||
        (error.retryAfterMs ?? 0) > 2000
      )
        throw error;
      const backoff =
        100 * 2 ** (attempts - 1) + Math.floor(Math.random() * 100);
      await sleep(Math.max(backoff, error.retryAfterMs ?? 0));
    }
  };
}

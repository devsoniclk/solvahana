import { pollMs, staleMs } from "../worker/monitor.js";

export const validCheckoutSecret = (
  value: string | undefined,
): value is string =>
  typeof value === "string" && /^[-_a-zA-Z0-9]{43}$/.test(value);

function integer(
  raw: string | undefined,
  fallback: number,
  min: number,
  max: number,
  name: string,
) {
  if (raw === undefined) return fallback;
  if (!/^[1-9][0-9]*$/.test(raw) || Number(raw) < min || Number(raw) > max)
    throw Error(name + " must be an integer from " + min + " to " + max);
  return Number(raw);
}

function checkDatabase(raw: string) {
  try {
    const url = new URL(raw);
    if (
      !["postgres:", "postgresql:"].includes(url.protocol) ||
      !url.hostname ||
      !/^\/[^/]+$/.test(url.pathname) ||
      url.hash ||
      url.port === "0" ||
      /\s/.test(raw)
    )
      throw Error();
    decodeURIComponent(raw);
  } catch {
    throw Error(
      "DATABASE_URL must be a PostgreSQL URL with a host and a database name",
    );
  }
}

// Safe to print. Credentials and connection strings stay out of this object.
export function configuration(env: NodeJS.ProcessEnv, keyMode = false) {
  if (
    env.SOLVAHANA_NETWORK !== "mock" ||
    env.NODE_ENV === "production" ||
    env.MAINNET_ENABLED ||
    env.SOLANA_RPC_URL ||
    env.MULTIHOPPER_API_KEY
  )
    throw Error("Only isolated mock configuration is enabled");
  if (env.CONTAINER !== undefined && env.CONTAINER !== "mock")
    throw Error("CONTAINER must be mock or unset");
  const local = env.DATABASE_URL === undefined;
  if (local && env.CONTAINER)
    throw Error("Container mode requires DATABASE_URL");
  if (!local) {
    checkDatabase(env.DATABASE_URL!);
    if (!keyMode && !validCheckoutSecret(env.CHECKOUT_SECRET))
      throw Error(
        "Set CHECKOUT_SECRET to 32 random bytes encoded as base64url",
      );
  } else if (env.CHECKOUT_SECRET !== undefined)
    throw Error(
      "Unset CHECKOUT_SECRET for embedded storage. The service manages its local key.",
    );
  if (
    env.SOLVAHANA_METRICS_TOKEN !== undefined &&
    !/^[a-f0-9]{64}$/.test(env.SOLVAHANA_METRICS_TOKEN)
  )
    throw Error(
      "SOLVAHANA_METRICS_TOKEN must contain 64 lowercase hexadecimal characters",
    );
  if (
    env.SOLVAHANA_METRICS_TOKEN &&
    env.SOLVAHANA_METRICS_TOKEN === env.SOLVAHANA_BACKUP_KEY?.toLowerCase()
  )
    throw Error("Use a separate SOLVAHANA_METRICS_TOKEN");
  const port = integer(env.PORT, 3400, 1, 65535, "PORT");
  if (env.CONTAINER && port !== 3400)
    throw Error("Container mode requires PORT 3400 for the health check");
  const interval = integer(
    env.SOLVAHANA_POLL_MS,
    pollMs,
    1000,
    60000,
    "SOLVAHANA_POLL_MS",
  );
  return {
    network: "mock",
    metricsEnabled: Boolean(env.SOLVAHANA_METRICS_TOKEN),
    local,
    host: env.CONTAINER ? "0.0.0.0" : "127.0.0.1",
    port,
    pollMs: interval,
    staleMs: Math.max(staleMs, 3 * interval),
    delaySeconds: Math.max(30, Math.ceil((2 * interval) / 1000)),
  };
}

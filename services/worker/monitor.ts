export const pollMs = 2500;
export const staleMs = 15000;

export function monitorWorker(
  run: () => Promise<number>,
  now: () => number = Date.now,
  reportFailure = () => console.error("Simulation queue unavailable"),
  staleAfterMs = staleMs,
) {
  let lastAttempt: number | null = null;
  let lastSuccess: number | null = null;
  let failures = 0;
  let active: Promise<void> | undefined;
  let stopped = false;
  function tick() {
    if (stopped) return Promise.resolve();
    if (active) return active;
    lastAttempt = now();
    active = Promise.resolve()
      .then(run)
      .then(
        () => {
          lastSuccess = now();
          failures = 0;
        },
        () => {
          failures++;
          if (failures === 1) reportFailure();
        },
      )
      .finally(() => {
        active = undefined;
      });
    return active;
  }
  function status() {
    const time = now();
    const state = stopped
      ? "stopped"
      : failures
        ? "failed"
        : lastSuccess === null
          ? lastAttempt !== null && time - lastAttempt >= staleAfterMs
            ? "stale"
            : "starting"
          : time - lastSuccess >= staleAfterMs
            ? "stale"
            : "healthy";
    return {
      state,
      lastSuccess:
        lastSuccess === null ? null : new Date(lastSuccess).toISOString(),
      consecutiveFailures: failures,
    };
  }
  async function stop() {
    stopped = true;
    await active;
  }
  return { tick, status, stop };
}
export type WorkerStatus = ReturnType<typeof monitorWorker>["status"];

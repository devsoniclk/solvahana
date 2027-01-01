import { createReports } from "../sdk/index.js";

const key = process.env.SOLVAHANA_AUDITOR_KEY;
if (!key) {
  console.error(
    "Set SOLVAHANA_AUDITOR_KEY to the local sandbox auditor credential.",
  );
  process.exitCode = 1;
} else {
  const reports = createReports({
    key,
    port: Number(process.env.PORT ?? 3400),
  });
  const { queue } = await reports.operations();
  const { orders, next } = await reports.orders({ limit: 10 });
  console.log({
    pending: queue.pending,
    returned: orders.length,
    hasMore: Boolean(next),
  });
}

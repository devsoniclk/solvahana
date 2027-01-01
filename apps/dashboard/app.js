const $ = (id) => document.getElementById(id);
const checkout = location.hash.match(/^#checkout\/([\w-]{43})$/)?.[1];
let key = "",
  timer;
function amount(s) {
  return (
    (BigInt(s) / 1000000n).toLocaleString("en-US") +
    "." +
    s.padStart(7, "0").slice(-6)
  );
}
async function run(fn) {
  $("error").hidden = true;
  try {
    await fn();
  } catch (e) {
    const dialog = document.querySelector?.("dialog[open]");
    if (dialog) {
      let error = dialog.querySelector(".dialog-error");
      if (!error) {
        error = node("p", "");
        error.className = "dialog-error";
        error.setAttribute("role", "alert");
        dialog.append(error);
        dialog.addEventListener("close", () => error.remove(), { once: true });
      }
      error.textContent = e.message;
      error.scrollIntoView({ block: "nearest" });
      return;
    }
    $("error").textContent = e.message;
    $("error").hidden = false;
  }
}
async function request(path, body, requestId, signal) {
  if (!body || checkout || requestId)
    return sendRequest(path, body, requestId, signal);
  const id = crypto.randomUUID();
  try {
    const result = await sendRequest(
      path,
      body,
      id,
      AbortSignal.timeout(10000),
    );
    if (!result?.id) throw Error("Missing mutation result");
    return result;
  } catch (error) {
    if (error.status >= 400 && error.status < 500 && error.status !== 408)
      throw error;
    return checkAction(path, body, id);
  }
}

async function checkAction(path, body, id) {
  const panel = node("div", "");
  panel.className = "panel";
  const label =
    body.reference ||
    body.terms?.reference ||
    path.split("/")[3] ||
    "Workspace";
  const action = path.split("/").at(-1);
  const message = node("p", "");
  const check = node("button", "Check status");
  const close = node("button", "Dismiss");
  close.onclick = () => panel.remove();
  panel.append(node("strong", label + " · " + action), message, check, close);
  $("action-checks").append(panel);
  async function lookup() {
    check.disabled = true;
    message.textContent = "Checking whether the action was recorded…";
    try {
      const result = await sendRequest(
        "/v1/mutations/status",
        undefined,
        id,
        AbortSignal.timeout(10000),
      );
      if (result.state === "Committed" && result.id) {
        message.textContent =
          "Action recorded. Result ID " +
          result.id +
          (path.includes("/payment-requests")
            ? " · Use Show link on an open invoice to retrieve its active link."
            : "");
        check.hidden = true;
        return { id: result.id };
      }
    } catch (error) {
      if (error.status === 401) throw error;
    } finally {
      check.disabled = false;
    }
    message.textContent =
      "Outcome unknown. Check again and review activity before repeating this action.";
  }
  check.onclick = () =>
    run(async () => {
      if (await lookup()) await refresh();
    });
  const result = await lookup();
  if (result) return result;
  throw Error(
    "Could not confirm the action. No automatic resubmission was made.",
  );
}

async function sendRequest(path, body, requestId, signal) {
  const headers = {};
  if (key) headers.Authorization = "Bearer " + key;
  if (requestId) headers["Idempotency-Key"] = requestId;
  if (body) {
    headers["Content-Type"] = "application/json";
    headers["Idempotency-Key"] ??= crypto.randomUUID();
  }
  const res = await fetch(path, {
    method: body ? "POST" : "GET",
    headers,
    body: JSON.stringify(body),
    redirect: "error",
    signal:
      signal ??
      (path.startsWith("/v1/reports/") && !$("login").hidden
        ? AbortSignal.timeout(12000)
        : undefined),
    ...(checkout ? { signal: AbortSignal.timeout(10000) } : {}),
  });
  if (!res.ok) {
    if (res.status === 401 && key && !$("desk").hidden) {
      key = "";
      location.replace(location.pathname + "?signed-out");
      throw Error("Access expired. Connect with an active key.");
    }
    const e = await res.json();
    throw Object.assign(Error(e.message + " · " + e.correlationId), {
      status: res.status,
    });
  }
  if (path.startsWith("/v1/reports/audit?"))
    return { events: await res.json(), next: res.headers.get("X-Next-Cursor") };
  if (path.split("?")[0] === "/v1/reports/export") {
    return {
      filename:
        res.headers
          .get("content-disposition")
          ?.match(/filename="(mock-orders[-a-zA-Z0-9]*\.csv)"/)?.[1] ??
        "mock-orders.csv",
      file: await res.blob(),
      summary: JSON.parse(res.headers.get("X-Export-Summary")),
    };
  }
  return res.json();
}
function node(type, text) {
  const el = document.createElement(type);
  el.textContent = text;
  return el;
}
function forgetLink() {
  $("issued").hidden = true;
  $("url").removeAttribute("href");
  delete $("url").dataset.link;
  $("issued-reference").textContent = "";
  $("copy").textContent = "Copy link";
}
$("hide-link").onclick = forgetLink;
async function confirmLink(label, reference, operation) {
  const dialog = $("link-dialog");
  const warning = {
    rotate:
      "The current checkout link will stop working immediately. Share the new link with the payer.",
    revoke:
      "The current checkout link will stop working immediately. The invoice will return to Draft.",
    cancel:
      "This permanently cancels the invoice and invalidates any open checkout link.",
  }[operation];
  if (!warning) return true;
  $("link-title").textContent = label + " for " + reference + "?";
  $("link-warning").textContent = warning;
  $("link-confirm").textContent = label;
  dialog.returnValue = "";
  dialog.showModal();
  return new Promise((resolve) =>
    dialog.addEventListener(
      "close",
      () => resolve(dialog.returnValue === "confirm"),
      { once: true },
    ),
  );
}
let referenceFilter = "",
  queueFilter = "",
  completedFilter = "",
  cursors = [],
  refreshSequence = 0;
function resetOrders(queue = "", reference = "", completedOn = "") {
  completedFilter = $("completed-on").value = completedOn;
  referenceFilter = $("lookup").value = reference;
  queueFilter = $("queue").value = queue;
  cursors = [];
}
$("queue").onchange = () => {
  if ($("queue").value) $("completed-on").value = "";
};
$("completed-on").oninput = () => {
  if ($("completed-on").value) $("queue").value = "";
};
$("flow-orders").onclick = () => {
  resetOrders("", "", flowSelection);
  navigate(true);
  run(refresh);
};
$("search").onsubmit = (e) => {
  e.preventDefault();
  resetOrders($("queue").value, $("lookup").value, $("completed-on").value);
  run(refresh);
};
for (const queue of ["pending", "delayed", "review", ""]) {
  $(queue ? queue + "-orders" : "clear-search").onclick = () => {
    resetOrders(queue);
    if (queue) navigate(true);
    run(refresh);
  };
}
const queues = {
  pending: "Pending payments",
  delayed: "Delayed payments",
  review: "Needs review",
};
const reasons = {
  missing_payment: "Missing payment",
  missing_completion: "Missing completion",
  unexpected_completion: "Unexpected completion",
  unexpected_payment: "Unexpected payment",
};
let flowDays = [],
  flowSelection = null,
  flowRequest;

function summarizeFlow(days) {
  let incoming = 0n,
    outgoing = 0n,
    maximum = 0n;
  for (const day of days) {
    const received = BigInt(day.incoming),
      sent = BigInt(day.outgoing);
    incoming += received;
    outgoing += sent;
    if (received > maximum) maximum = received;
    if (sent > maximum) maximum = sent;
  }
  return { incoming, outgoing, maximum };
}
function validateFlow(report) {
  if (
    report?.mint !== "MOCK_USD" ||
    !Array.isArray(report.days) ||
    report.days.length !== 30
  )
    throw Error("Invalid cash flow report");
  let previous;
  for (const { date, incoming, outgoing } of report.days) {
    const time = Date.parse(date);
    if (
      typeof date !== "string" ||
      !/^\d{4}-\d{2}-\d{2}$/.test(date) ||
      !Number.isFinite(time) ||
      new Date(time).toISOString().slice(0, 10) !== date ||
      (previous !== undefined && time - previous !== 86400000) ||
      [incoming, outgoing].some(
        (value) => typeof value !== "string" || !/^(0|[1-9]\d*)$/.test(value),
      )
    )
      throw Error("Invalid cash flow day");
    previous = time;
  }
  return report.days;
}

// Format without floating point or locale-specific grouping for CSV consumers.
function flowDecimal(value) {
  const digits = String(value < 0n ? -value : value).padStart(7, "0");
  return (value < 0n ? "-" : "") + digits.slice(0, -6) + "." + digits.slice(-6);
}
function flowExport(days) {
  const rows = days.map(({ date, incoming, outgoing }) => {
    const received = BigInt(incoming),
      sent = BigInt(outgoing);
    return [
      date,
      flowDecimal(received),
      flowDecimal(sent),
      flowDecimal(received - sent),
    ];
  });
  const header =
    "completion_date_utc,incoming_mock_usd,outgoing_mock_usd,net_mock_usd";
  return {
    rows,
    filename:
      "mock-cash-flow-" + days[0].date + "-to-" + days.at(-1).date + ".csv",
    csv: [header, ...rows.map((row) => row.join(",")), ""].join("\r\n"),
  };
}
$("flow-toggle").onclick = () => {
  const table = $("flow-table");
  table.hidden = !table.hidden;
  $("flow-toggle").setAttribute("aria-expanded", String(!table.hidden));
};
function compareFlow(days) {
  if (days.length < 14) return null;
  const prior = summarizeFlow(days.slice(-14, -7));
  const current = summarizeFlow(days.slice(-7));
  const net = (flow) => flow.incoming - flow.outgoing;
  return [
    ["Net change", net(prior), net(current) - net(prior)],
    ["Incoming", prior.incoming, current.incoming - prior.incoming],
    ["Outgoing", prior.outgoing, current.outgoing - prior.outgoing],
  ];
}

function signedFlow(value) {
  return (
    (value < 0n ? "−" : value > 0n ? "+" : "") +
    amount(String(value < 0n ? -value : value))
  );
}

function renderComparison(days) {
  const rows = compareFlow(days);
  $("flow-comparison").hidden = !rows;
  if (!rows) return;
  $("flow-periods").textContent =
    `Current ${days.at(-7).date} – ${days.at(-1).date} · Previous ${days.at(-14).date} – ${days.at(-8).date}`;
  $("flow-differences").replaceChildren(
    ...rows.map(([label, prior, delta]) => {
      const row = node("div", "");
      row.append(
        node("strong", label),
        node("span", "Previous " + signedFlow(prior)),
        node("b", "Difference " + signedFlow(delta)),
      );
      return row;
    }),
  );
}

function renderFlow() {
  const days = flowDays.slice(-Number($("flow-range").value));
  const { incoming, outgoing, maximum } = summarizeFlow(days);
  const snapshot = flowExport(days);
  $("flow-rows").replaceChildren(
    ...snapshot.rows.map((row) => {
      const tr = node("tr", "");
      for (const value of row) tr.append(node("td", value));
      return tr;
    }),
  );
  $("flow-save").onclick = () =>
    download(
      new Blob([snapshot.csv], { type: "text/csv;charset=utf-8" }),
      snapshot.filename,
    );
  renderComparison(days.length === 7 ? flowDays : []);
  $("flow-net").textContent = signedFlow(incoming - outgoing);
  $("flow-in").textContent = amount(String(incoming));
  $("flow-out").textContent = amount(String(outgoing));
  $("flow-empty").hidden = maximum !== 0n;
  $("flow-plot").hidden = maximum === 0n;
  $("flow-orders").hidden = true;
  if (!maximum) return;
  const plot = $("flow-plot");
  const restoreFocus = plot.contains(document.activeElement);
  const format = new Intl.DateTimeFormat("en-US", {
    month: "short",
    day: "numeric",
    timeZone: "UTC",
  });
  const buttons = days.map((day, i) => {
    const button = node("button", "");
    const label = format.format(new Date(day.date));
    const detail =
      label +
      " · In " +
      amount(day.incoming) +
      " · Out " +
      amount(day.outgoing);
    button.setAttribute("aria-label", detail);
    const graphic = document.createElementNS(
      "http://www.w3.org/2000/svg",
      "svg",
    );
    graphic.setAttribute("viewBox", "0 0 24 100");
    graphic.setAttribute("preserveAspectRatio", "none");
    graphic.setAttribute("aria-hidden", "true");
    for (const [x, value] of [
      [1, day.incoming],
      [13, day.outgoing],
    ]) {
      const bar = document.createElementNS(graphic.namespaceURI, "rect");
      const height = Number((BigInt(value) * 10000n) / maximum) / 100;
      bar.setAttribute("height", String(height));
      bar.setAttribute("y", String(100 - height));
      bar.setAttribute("x", String(x));
      bar.setAttribute("width", "10");
      bar.setAttribute("rx", "1");
      graphic.append(bar);
    }
    button.append(
      graphic,
      node("span", days.length === 7 ? label : i % 5 === 0 ? label : ""),
    );
    button.onclick = () => select(i);
    button.onkeydown = (event) => {
      const target = {
        ArrowLeft: i - 1,
        ArrowRight: i + 1,
        Home: 0,
        End: days.length - 1,
      }[event.key];
      if (typeof target !== "number") return;
      event.preventDefault();
      select(Math.max(0, Math.min(days.length - 1, target)), true);
    };
    return button;
  });
  function select(index, focus = false) {
    flowSelection = days[index].date;
    $("flow-orders").hidden =
      days[index].incoming === "0" && days[index].outgoing === "0";
    $("flow-orders").textContent = "View payments for " + flowSelection;
    buttons.forEach((button, i) => {
      button.tabIndex = index === i ? 0 : -1;
      button.setAttribute("aria-pressed", String(index === i));
    });
    $("flow-detail").textContent = buttons[index].getAttribute("aria-label");
    if (focus) buttons[index].focus();
  }
  plot.replaceChildren(...buttons);
  let selected = days.findIndex((day) => day.date === flowSelection);
  if (selected < 0)
    selected = days.findLastIndex(
      (day) => day.incoming !== "0" || day.outgoing !== "0",
    );
  select(selected, restoreFocus);
  revealFlowDay();
}
function revealFlowDay() {
  const plot = $("flow-plot");
  const selected = plot.querySelector('[aria-pressed="true"]');
  if (!selected || plot.hidden) return;
  const scroller = plot.parentElement;
  const offset =
    selected.getBoundingClientRect().left - plot.getBoundingClientRect().left;
  scroller.scrollLeft =
    offset - (scroller.clientWidth - selected.offsetWidth) / 2;
}
if (typeof ResizeObserver !== "undefined") {
  new ResizeObserver(revealFlowDay).observe($("flow-plot").parentElement);
}
$("flow-range").onchange = () => {
  flowSelection = null;
  if (flowDays.length) renderFlow();
};
$("flow-retry").onclick = () => loadFlow();
async function loadFlow() {
  const retry = $("flow-retry");
  retry.disabled = true;
  retry.textContent = "Refreshing…";
  if (!flowDays.length) {
    $("flow-status").textContent = "Loading cash flow…";
    $("flow-status").hidden = false;
  }
  flowRequest?.abort();
  const controller = (flowRequest = new AbortController());
  try {
    const report = await request(
      "/v1/reports/cash-flow",
      undefined,
      undefined,
      AbortSignal.any([controller.signal, AbortSignal.timeout(10000)]),
    );
    if (controller !== flowRequest) return;
    flowDays = validateFlow(report);
    $("flow-body").hidden = false;
    renderFlow();
    const received = new Date().toISOString();
    $("flow-updated").textContent =
      `Received ${received.slice(0, 10)} · ${received.slice(11, 19)} UTC`;
    $("flow-updated").hidden = false;
    retry.textContent = "Refresh cash flow";
    $("flow-status").hidden = true;
  } catch {
    if (controller !== flowRequest) return;
    flowDays = [];
    $("flow-save").onclick = null;
    $("flow-body").hidden = true;
    $("flow-updated").hidden = true;
    retry.textContent = "Retry cash flow";
    $("flow-status").textContent =
      "Cash flow unavailable. Retry to load the latest report.";
    $("flow-status").hidden = false;
  } finally {
    if (controller === flowRequest) retry.disabled = false;
  }
}

let refreshFailures = 0;
function retryDelay(status, failures) {
  if (status != null && status !== 408 && status !== 429 && status < 500)
    return 0;
  return Math.max(
    status === 429 ? 60 : 0,
    Math.min(60, 5 * 2 ** Math.min(failures, 4)),
  );
}

async function refresh() {
  const sequence = ++refreshSequence;
  clearTimeout(timer);
  if (refreshFailures)
    $("connection-status").textContent =
      "Reconnecting… Displayed payments may be out of date.";
  const query = new URLSearchParams({ limit: "25" });
  if (completedFilter) query.set("completedOn", completedFilter);
  if (referenceFilter) query.set("reference", referenceFilter);
  if (queueFilter) query.set("queue", queueFilter);
  if (cursors.length) query.set("before", cursors.at(-1));
  const signal = AbortSignal.timeout(12000);
  const report = (name) =>
    request("/v1/reports/" + name, undefined, undefined, signal);
  const reports = await Promise.all([
    report("orders?" + query),
    report("volume"),
    report("operations"),
  ]).catch((error) => {
    if (sequence !== refreshSequence) return null;
    if (!key || $("desk").hidden) throw error;
    const delay = retryDelay(error.status, refreshFailures);
    $("connection-status").hidden = false;
    $("connection-status").textContent =
      "Refresh failed. Displayed payments may be out of date. " +
      (delay
        ? "Retrying in " + delay + " seconds."
        : "Check your filters or access and refresh.");
    if (!delay) throw error;
    refreshFailures++;
    timer = setTimeout(() => run(refresh), delay * 1000);
    return null;
  });
  if (!reports || sequence !== refreshSequence) return;
  refreshFailures = 0;
  $("connection-status").hidden = true;
  const [
    { orders, frozen, scopes, next },
    totals,
    { worker, queue, agentBudget },
  ] = reports;
  $("worker-state").textContent = "Simulation worker · " + worker.state;
  $("worker-state").dataset.alert = String(worker.state !== "healthy");
  $("last-success").textContent = worker.lastSuccess
    ? "Last successful check " + new Date(worker.lastSuccess).toLocaleString()
    : "Waiting for first successful check";
  $("pending-orders").textContent = queue.pending + " pending";
  $("delayed-orders").textContent =
    queue.delayed + " delayed (≥ " + queue.delaySeconds + "s)";
  $("review-orders").textContent = totals.reviewRequired + " need review";
  $("agent-limits").hidden = !agentBudget;
  if (agentBudget) {
    const b = agentBudget;
    $("agent-summary").textContent =
      "Agent proposals · " +
      (b.frozen
        ? "Frozen"
        : b.maxProposal === "0"
          ? "Budget exhausted"
          : b.requestLimit === 0
            ? "Paused by owner"
            : b.requestsLeft + " of " + b.requestLimit + " requests left");
    $("agent-capacity").textContent =
      amount(b.remaining) +
      " of " +
      amount(b.dailyLimit) +
      " MOCK_USD remaining over 24 hours · Maximum next draft " +
      amount(b.maxProposal) +
      " MOCK_USD";
    $("agent-release").textContent = b.nextReleaseAt
      ? "Oldest proposal leaves the budget on " +
        new Date(b.nextReleaseAt).toLocaleString()
      : "No agent proposals in the past 24 hours.";
  }
  $("order-pages").hidden = !next && !cursors.length;
  $("newer").disabled = !cursors.length;
  $("older").disabled = !next;
  $("page-number").textContent = "Page " + (cursors.length + 1);
  $("newer").onclick = () => {
    cursors.pop();
    run(refresh);
  };
  $("older").onclick = () => {
    if (next) {
      $("older").disabled = true;
      cursors.push(next);
      run(refresh);
    }
  };
  $("incoming").textContent = amount(totals.simulatedIncoming);
  $("outgoing").textContent = amount(totals.simulatedOutgoing);
  $("processing").textContent = totals.processing;
  void loadFlow();
  $("review-warning").hidden = totals.reviewRequired === "0";
  $("review-warning").textContent =
    totals.reviewRequired +
    " inconsistent records excluded from totals. Check order history before reconciling.";
  $("activity").textContent = completedFilter
    ? "Completed " +
      completedFilter +
      " UTC" +
      (referenceFilter ? " · " + referenceFilter : "")
    : referenceFilter
      ? "Results for " + referenceFilter
      : queues[queueFilter] || "Recent activity";
  $("empty-message").textContent = completedFilter
    ? "No matching payments completed on this date."
    : referenceFilter
      ? "No matching invoice or payout."
      : queueFilter
        ? "No orders in this queue."
        : "No activity yet.";
  if (
    frozen ||
    !orders.some(
      (o) =>
        o.linkId &&
        o.linkId === $("url").dataset.link &&
        Date.parse(o.expiry) > Date.now(),
    )
  )
    forgetLink();
  $("login").hidden = true;
  $("desk").hidden = $("access").hidden = $("logout").hidden = false;
  const can = (scope) => scopes.includes(scope);
  $("role").textContent = can("freeze")
    ? "Approver"
    : can("payouts:write")
      ? "Operator"
      : "Auditor";
  $("freeze").hidden = !can("freeze");
  $("frozen").hidden = !frozen;
  $("new-draft").hidden = frozen || !can("payouts:write");
  if ($("new-draft").hidden && $("draft").open) $("draft").close();
  $("empty-guide").textContent =
    queueFilter || referenceFilter || completedFilter
      ? "Clear filters to see all payments."
      : $("new-draft").hidden
        ? "Invoices and payouts will appear here."
        : "Select New payment to draft an invoice or payout.";
  $("freeze").textContent = frozen ? "Unfreeze workspace" : "Freeze workspace";
  $("freeze").onclick = () => {
    const dialog = $("pause-dialog");
    $("pause-title").textContent = $("freeze").textContent + "?";
    $("pause-confirm").textContent = $("freeze").textContent;
    $("pause-note").textContent = frozen
      ? "Operators will be able to create payments again. Active checkout links will accept simulated payments."
      : "This pauses new payments and prevents customers from using active checkout links across the workspace.";
    dialog.returnValue = "";
    dialog.onclose = () => {
      if (dialog.returnValue !== "confirm") return;
      run(async () => {
        await request("/v1/organization/freeze", { frozen: !frozen });
        await refresh();
      });
    };
    dialog.showModal();
  };
  $("rows").replaceChildren();
  $("empty").hidden = orders.length > 0;
  for (const o of orders) {
    const tr = node("tr", ""),
      actions = node("td", "");
    const expired =
      ["Draft", "Approved", "Open"].includes(o.state) &&
      Date.parse(o.expiry) <= Date.now();
    for (const v of [
      o.reference,
      o.kind,
      amount(o.amount),
      reasons[o.reviewReason] ||
        (o.pendingSince
          ? "Pending since " + new Date(o.pendingSince).toLocaleString()
          : expired
            ? "Expired"
            : o.state),
    ])
      tr.append(node("td", v));
    const statusCell = tr.lastElementChild;
    const status = node("span", statusCell.textContent);
    status.dataset.state = o.reviewReason
      ? "ReviewRequired"
      : expired
        ? "Expired"
        : o.state;
    statusCell.replaceChildren(status);
    function action(label, route) {
      const b = node("button", label);
      b.onclick = () =>
        run(async () => {
          b.disabled = true;
          try {
            if (o.kind === "payout") return await reviewPayout(o.id, route);
            if (!(await confirmLink(label, o.reference, route))) return;
            const endpoint = ["recover", "rotate", "revoke"].includes(route)
              ? "payment-requests/" + o.linkId + "/" + route
              : route;
            forgetLink();
            const result = await request(
              "/v1/invoices/" + o.id + "/" + endpoint,
              {},
            );
            if (result.checkout) {
              $("url").href = result.checkout;
              $("url").dataset.link = result.id;
              $("issued-reference").textContent = o.reference + " · ";
              $("issued").hidden = false;
            }
            await refresh();
          } finally {
            b.disabled = false;
          }
        });
      actions.append(b);
    }
    if (
      !queueFilter &&
      o.kind === "invoice" &&
      can("invoices:write") &&
      !expired
    ) {
      if (o.state === "Draft" && !frozen)
        action("Issue link", "payment-requests");
      if (o.state === "Open" && o.linkId) {
        if (!frozen) {
          action("Show link", "recover");
          action("Replace link", "rotate");
        }
        action("Revoke link", "revoke");
      }
      if (["Draft", "Open"].includes(o.state))
        action("Cancel invoice", "cancel");
    } else if (!queueFilter && o.kind === "payout") {
      action("Details", "details");
      if (
        !frozen &&
        o.isCreator &&
        can("payouts:write") &&
        ["Draft", "Approved"].includes(o.state)
      )
        action("Revise", "revise");
      if (!frozen && !expired && o.state === "Draft" && can("payouts:approve"))
        action("Review", "approve");
      if (o.state === "Draft" && can("payouts:approve"))
        action("Reject", "reject");
      if (
        o.isCreator &&
        can("payouts:write") &&
        ["Draft", "Approved"].includes(o.state)
      )
        action("Withdraw", "withdraw");
      if (
        !frozen &&
        !expired &&
        o.state === "Approved" &&
        can("payouts:prepare")
      )
        action("Review simulation", "prepare");
    }
    if (o.paymentId && can("payments:read")) {
      const button = node(
        "button",
        o.reviewReason || o.state === "Processing" ? "View status" : "Receipt",
      );
      button.onclick = () => run(() => showReceipt(o.paymentId));
      actions.append(button);
    }
    const historyButton = node("button", "History");
    historyButton.setAttribute(
      "aria-label",
      "History for " + o.kind + " " + o.reference,
    );
    historyButton.onclick = () => openHistory(o);
    actions.append(historyButton);
    if (actions.children.length > 2) {
      const buttons = Array.from(actions.children);
      const primary =
        buttons.find((button) =>
          ["Review", "Review simulation", "Receipt", "View status"].includes(
            button.textContent,
          ),
        ) || buttons[0];
      const more = node("button", "More");
      more.setAttribute("aria-label", "More actions for " + o.reference);
      more.setAttribute("aria-haspopup", "dialog");
      more.onclick = () => {
        const dialog = $("order-actions");
        $("action-title").textContent = o.reference;
        $("action-amount").textContent =
          amount(o.amount) + " MOCK_USD · " + status.textContent;
        $("action-list").replaceChildren(
          ...buttons.filter((b) => b !== primary),
        );
        dialog.showModal();
      };
      actions.replaceChildren(primary, more);
    }
    tr.append(actions);
    $("rows").append(tr);
  }
  timer = setTimeout(
    () => run(refresh),
    queue.pending !== "0" || worker.state !== "healthy" ? 6000 : 30000,
  );
}
const features = [
  [$("feature-title").textContent, $("feature-note").textContent],
  [
    "Review before release.",
    "Draft a payout with an operator key, then switch to an approver key to check its terms.",
  ],
  [
    "Trace every payment.",
    "Follow an order from draft to receipt, inspect its history and export records for reconciliation.",
  ],
];
let slide = 0;
function feature(delta) {
  slide = (slide + delta + features.length) % features.length;
  [$("feature-title").textContent, $("feature-note").textContent] =
    features[slide];
  Array.from($("steps").children).forEach((dot, i) =>
    dot.classList.toggle("current", i === slide),
  );
}
// Close before the chosen action opens its own confirmation or history dialog.
$("action-list").addEventListener?.(
  "click",
  (event) => {
    if (event.target.closest("button")) $("order-actions").close();
  },
  true,
);
$("previous-feature").onclick = () => feature(-1);
$("next-feature").onclick = () => feature(1);
function reveal(show) {
  $("key").type = show ? "text" : "password";
  $("reveal").setAttribute("aria-pressed", String(show));
  $("reveal").setAttribute(
    "aria-label",
    show ? "Hide API key" : "Show API key",
  );
}
$("reveal").onclick = () => reveal($("key").type === "password");
$("connect").onsubmit = async (e) => {
  e.preventDefault();
  const submit = $("connect-button");
  if (submit.disabled) return;
  submit.disabled = $("key").disabled = true;
  $("login-error").hidden = true;
  $("connect-text").textContent = "Connecting…";
  key = $("key").value.trim();
  $("key").value = "";
  reveal(false);
  try {
    if (!key) throw Object.assign(Error(), { status: 401 });
    await refresh();
    $("home-nav").focus({ preventScroll: true });
    window.scrollTo(0, 0);
  } catch (error) {
    key = "";
    $("login-error").textContent =
      error.status === 401
        ? "This key is invalid or expired. Check your sandbox key and try again."
        : error.status === 403
          ? "Use an operator, approver or auditor key to open the dashboard."
          : "Could not reach the workspace. Check the local service and try again.";
    $("login-error").hidden = false;
  } finally {
    submit.disabled = $("key").disabled = false;
    $("connect-text").textContent = "Connect workspace";
    if (!$("login").hidden) $("key").focus();
  }
};
function navigate(payments) {
  const current = payments ? "payments-nav" : "home-nav";
  for (const id of ["home-nav", "payments-nav"]) {
    if (id === current) $(id).setAttribute("aria-current", "page");
    else $(id).removeAttribute("aria-current");
  }
  $("desk").classList.toggle("payments-view", payments);
  $("page-title").textContent = payments ? "Payments" : "Overview";
  window.scrollTo(0, 0);
  if (payments) {
    $("lookup").focus({ preventScroll: true });
  }
}
for (const id of ["home-nav", "payments-nav"]) {
  $(id).onclick = (event) => {
    event.preventDefault();
    navigate(id === "payments-nav");
  };
}
$("new-draft").onclick = () => $("draft").showModal();
$("cancel-draft").onclick = () => $("draft").close();
// Convert using strings so the smallest unit survives even above 2^53.
function draftUnits(value, decimal) {
  if (!(decimal ? /^(0|[1-9]\d*)(\.\d{1,6})?$/ : /^[1-9]\d{0,19}$/).test(value))
    return null;
  const [whole, fraction = ""] = value.split(".");
  const units = BigInt(decimal ? whole + fraction.padEnd(6, "0") : whole);
  return units > 0n && units <= 18446744073709551615n ? String(units) : null;
}
function previewDraft() {
  const input = $("draft-amount");
  const decimal = $("draft-unit").value === "decimal";
  const units = draftUnits(input.value, decimal);
  input.inputMode = decimal ? "decimal" : "numeric";
  input.maxLength = decimal ? 21 : 20;
  input.placeholder = decimal ? "1.00" : "1000000";
  const hint = decimal
    ? "Enter a positive amount with up to 6 decimal places."
    : "Enter a positive whole number in atomic units.";
  input.setCustomValidity(input.value && !units ? hint : "");
  $("preview-amount").textContent = !input.value
    ? "1,000,000 units = 1 MOCK_USD"
    : !units
      ? hint
      : decimal
        ? BigInt(units).toLocaleString("en-US") + " atomic units"
        : amount(units) + " MOCK_USD";
}
$("draft-amount").oninput = previewDraft;
$("draft-unit").onchange = () => {
  const decimal = $("draft-unit").value === "decimal";
  const input = $("draft-amount");
  const units = draftUnits(input.value, !decimal);
  input.value = !units
    ? ""
    : decimal
      ? amount(units).replaceAll(",", "")
      : units;
  previewDraft();
};
if (location.search === "?signed-out") {
  history.replaceState(null, "", location.pathname);
  $("error").textContent = "Your access ended. Connect with an active key.";
  $("error").hidden = false;
}
$("access").onclick = () =>
  run(async () => {
    const access = await request("/v1/access");
    const details = $("access-data");
    details.replaceChildren();
    for (const [name, value] of Object.entries({
      Workspace: access.workspace,
      "Workspace ID": access.tenant,
      "Credential ID": access.id,
      Generation: String(access.generation),
      Expires: new Date(access.expires).toLocaleString(),
      Permissions: access.scopes.join(", "),
    }))
      details.append(node("dt", name), node("dd", value));
    $("access-dialog").showModal();
  });
$("logout").onclick = () => location.reload();
$("refresh").onclick = () => run(refresh);
$("create").onsubmit = (e) => {
  e.preventDefault();
  const submit = $("draft-submit");
  if (submit.disabled) return;
  const { kind, reference, amount, description } = Object.fromEntries(
    new FormData(e.target),
  );
  run(async () => {
    const units = draftUnits(amount, $("draft-unit").value === "decimal");
    if (!units) return;
    submit.disabled = true;
    try {
      await request("/v1/" + kind, {
        reference,
        description,
        amount: units,
        mint: "MOCK_USD",
        recipient: "mock-merchant",
        expiry: new Date(Date.now() + 86400000).toISOString(),
      });
    } finally {
      submit.disabled = false;
    }
    e.target.reset();
    previewDraft();
    $("draft").close();
    resetOrders();
    await refresh();
  });
};
$("copy").onclick = () =>
  run(async () => {
    if (!$("url").hasAttribute("href")) return;
    await navigator.clipboard.writeText($("url").href);
    $("copy").textContent = "Copied";
  });
function download(data, filename) {
  const a = node("a", "");
  a.href = URL.createObjectURL(data);
  a.download = filename;
  a.click();
  setTimeout(() => URL.revokeObjectURL(a.href), 1000);
}
let exportController,
  exportVersion = 0,
  exportFile;
function resetExport() {
  exportController?.abort();
  exportController = undefined;
  exportVersion++;
  exportFile = null;
  $("export-save").disabled = true;
  $("export-preview").disabled = false;
  $("export-summary").replaceChildren();
  $("export-status").textContent = "";
}
$("csv").onclick = () => {
  resetExport();
  const today = new Date().toISOString().slice(0, 10);
  $("export-from").value = today.slice(0, 8) + "01";
  $("export-through").value = today;
  $("export-kind").value = $("export-state").value = "";
  $("export-dialog").showModal();
};
$("export-close").onclick = () => $("export-dialog").close();
$("export-dialog").onclose = resetExport;
$("export-form").oninput = resetExport;
$("export-all").onclick = () => {
  resetExport();
  $("export-from").value = $("export-through").value = "";
  $("export-status").textContent =
    "All dates selected. Type and status filters still apply.";
};
$("export-form").onsubmit = async (e) => {
  e.preventDefault();
  resetExport();
  const version = exportVersion;
  const from = $("export-from").value,
    through = $("export-through").value;
  const status = $("export-status");
  if ((from || through) && (!from || !through || from > through)) {
    status.textContent =
      "Enter both dates in chronological order or select All time.";
    return;
  }
  const filters = new URLSearchParams(from ? { from, through } : {});
  for (const name of ["kind", "state"]) {
    const value = $("export-" + name).value;
    if (value) filters.set(name, value);
  }
  const query = filters.size ? "?" + filters : "";
  $("export-preview").disabled = true;
  status.textContent = "Preparing CSV…";
  try {
    exportController = new AbortController();
    const { file, summary, filename } = await request(
      "/v1/reports/export" + query,
      undefined,
      undefined,
      exportController.signal,
    );
    if (version !== exportVersion || !$("export-dialog").open) return;
    for (const [label, value] of Object.entries({
      Orders: summary.rows,
      "Simulated incoming": amount(summary.incoming) + " MOCK_USD",
      "Simulated outgoing": amount(summary.outgoing) + " MOCK_USD",
      Processing: summary.processing,
      "Needs review": summary.review,
    }))
      $("export-summary").append(node("dt", label), node("dd", value));
    status.textContent =
      (from ? from + " through " + through + " UTC" : "All time") +
      " · " +
      (summary.review
        ? "Flagged orders are excluded from totals."
        : "Only completed simulations count toward totals.");
    exportFile = { file, filename };
    $("export-save").disabled = false;
  } catch (error) {
    if (version === exportVersion) status.textContent = error.message;
  } finally {
    if (version === exportVersion) $("export-preview").disabled = false;
  }
};
$("export-save").onclick = () => {
  if (exportFile) download(exportFile.file, exportFile.filename);
};
let receiptSequence = 0;
$("close-receipt").onclick = () => $("receipt").close();
$("receipt").onclose = () => {
  receiptSequence++;
};
async function showReceipt(id) {
  const version = ++receiptSequence;
  const record = await request("/v1/payments/" + id);
  if (version !== receiptSequence) return;
  const dialog = $("receipt");
  $("receipt-title").textContent =
    record.state === "Simulated" ? "Simulation receipt" : "Payment record";
  $("receipt-notice").textContent = record.notice;
  $("receipt-data").replaceChildren();
  const values = {
    Status:
      record.state === "ReviewRequired" ? "Review required" : record.state,
    Reference: record.reference,
    Type: record.kind === "invoice" ? "Incoming invoice" : "Outgoing payout",
    Revision: String(record.revision),
    Amount: amount(record.amount) + " " + record.mint,
    "Atomic units": record.amount,
    "Token fee": amount(record.fee) + " " + record.mint,
    "SOL fee": record.feeLamports + " lamports",
    Initiated: new Date(record.created).toLocaleString(),
    Simulated: record.simulated_at
      ? new Date(record.simulated_at).toLocaleString()
      : "—",
    "Order ID": record.orderId,
    "Payment ID": record.id,
  };
  for (const [key, value] of Object.entries(values))
    $("receipt-data").append(node("dt", key), node("dd", value));
  $("refresh-receipt").hidden = record.state === "Simulated";
  $("refresh-receipt").onclick = () =>
    run(async () => {
      try {
        await showReceipt(id);
        await refresh();
      } catch (error) {
        dialog.close();
        throw error;
      }
    });
  $("download-receipt").onclick = () =>
    download(
      new Blob([JSON.stringify(record, null, 2) + "\n"], {
        type: "application/json",
      }),
      "mock-payment-" + record.id + ".json",
    );
  if (!dialog.open) dialog.showModal();
}
if (checkout) {
  $("login").hidden = true;
  $("checkout").hidden = false;
  startCheckout();
} else if (location.hash.startsWith("#checkout/")) {
  $("login").hidden = true;
  $("checkout").hidden = false;
  $("payment-stage").textContent = "Invalid checkout link";
  $("payment-note").textContent =
    "Ask the merchant for the complete payment link.";
}
function startCheckout() {
  const path = "/checkout/" + checkout;
  const paymentRequestId = crypto.randomUUID();
  const pay = $("pay"),
    check = $("check-status"),
    clock = $("checkout-clock");
  let poll,
    countdown,
    busy = false,
    attempted = false,
    failures = 0,
    deadline = 0;
  const date = (value) => new Date(value).toLocaleString();
  function status(stage, note, tone = "") {
    $("checkout-status").dataset.tone = tone;
    if ($("payment-stage").textContent !== stage)
      $("payment-stage").textContent = stage;
    if ($("payment-note").textContent !== note)
      $("payment-note").textContent = note;
  }
  function stop() {
    clearTimeout(poll);
    clearInterval(countdown);
    pay.hidden = check.hidden = true;
    clock.textContent = "";
  }
  function unavailable() {
    stop();
    $("details").replaceChildren();
    $("total").textContent = "Payment request";
    status(
      "Link unavailable",
      attempted
        ? "The link may have expired. Confirm the result with the merchant before trying another payment."
        : "This link may have expired or been withdrawn. Ask the merchant for a current link.",
      "warning",
    );
  }
  function render(data, started) {
    const state = data.state;
    const server = Date.parse(data.serverTime);
    deadline = started + Date.parse(data.expiry) - server;
    $("total").textContent = amount(data.total) + " " + data.mint;
    $("details").replaceChildren();
    const details = {
      Recipient: data.recipient,
      "Recipient amount": amount(data.amount) + " " + data.mint,
      "Token fee": amount(data.tokenFee) + " " + data.mint,
      "Network fee": data.lamports + " lamports",
      "Total debit": amount(data.total) + " " + data.mint,
      "Link expires": date(data.expiry),
    };
    if (data.submittedAt) details.Submitted = date(data.submittedAt);
    if (data.completedAt)
      details["Simulation completed"] = date(data.completedAt);
    for (const [label, value] of Object.entries(details))
      $("details").append(node("dt", label), node("dd", value));
    if (state === "Simulated") {
      status(
        "Simulation complete",
        "The mock payment was recorded. No further action is needed.",
        "done",
      );
      return;
    }
    check.hidden = false;
    if (state === "Processing") {
      attempted = true;
      const delayed =
        server - Date.parse(data.submittedAt) >= data.delaySeconds * 1000;
      status(
        delayed ? "Processing delayed" : "Processing",
        delayed
          ? "This is taking longer than expected. We’ll keep checking. Do not submit another payment."
          : "Waiting for the simulation worker. This page checks automatically.",
        delayed ? "warning" : "",
      );
      poll = setTimeout(() => refresh(), delayed ? 10000 : 3000);
      return;
    }
    if (state !== "Open") {
      status(
        "Review required",
        "Contact the merchant to reconcile this payment. Do not submit another payment.",
        "warning",
      );
      return;
    }
    if (data.frozen)
      status(
        "Payments paused",
        "The merchant has paused new payments. We’ll check again automatically.",
        "warning",
      );
    else if (attempted)
      status(
        "Request still open",
        "No payment was found at the last check. You can retry the same request.",
        "warning",
      );
    else
      status(
        "Review payment",
        "Check the recipient, amount and fees before simulating.",
      );
    pay.hidden = data.frozen;
    pay.textContent = attempted ? "Retry same request" : "Simulate payment";
    poll = setTimeout(() => refresh(), data.frozen ? 10000 : 30000);
    countdown = setInterval(updateClock, 1000);
    updateClock();
  }
  function updateClock() {
    const seconds = Math.ceil((deadline - performance.now()) / 1000);
    if (seconds <= 0) {
      unavailable();
      return;
    }
    clock.textContent =
      "Time remaining · " +
      Math.floor(seconds / 60) +
      "m " +
      String(seconds % 60).padStart(2, "0") +
      "s";
  }
  async function refresh(submit = false) {
    if (busy) return;
    if (submit && (pay.hidden || performance.now() >= deadline)) {
      if (!pay.hidden) unavailable();
      return;
    }
    busy = true;
    stop();
    try {
      if (submit) {
        attempted = true;
        status(
          "Submitting simulation",
          "Checking the result. Keep this page open.",
        );
        try {
          await request(
            path + "/payments",
            { simulate: true },
            paymentRequestId,
          );
        } catch {
          status(
            "Checking payment status",
            "The submission could not be confirmed. Checking before any retry.",
            "warning",
          );
        }
      }
      const started = performance.now();
      const data = await request(path);
      failures = 0;
      render(data, started);
    } catch (error) {
      stop();
      if (error.status === 404) {
        unavailable();
        return;
      }
      check.hidden = false;
      status(
        "Status unavailable",
        attempted
          ? "We’ll check again automatically. Do not submit another payment."
          : "We’ll retry the status check automatically.",
        "warning",
      );
      poll = setTimeout(
        () => refresh(),
        error.status === 429 ? 60000 : Math.min(30000, 3000 * 2 ** failures++),
      );
    } finally {
      busy = false;
    }
  }
  pay.onclick = () => refresh(true);
  check.onclick = () => refresh();
  refresh();
}
window.onhashchange = () => location.reload();

let payoutSequence = 0;
function revisionFields(p) {
  return {
    Amount: amount(p.amount) + " " + p.mint,
    Recipient: p.recipient,
    Purpose: p.description || "Unspecified",
    "Expiry (UTC)": new Date(p.expiry).toISOString(),
  };
}
function showRevisions(path, p, first, version) {
  const panel = $("revision-panel"),
    history = $("revision-history"),
    list = $("revision-list"),
    changes = $("revision-changes"),
    more = $("older-revisions"),
    message = $("revision-message");
  history.open = false;
  changes.replaceChildren();
  list.replaceChildren();
  message.textContent = "";
  panel.hidden = !first;
  if (!first) return;
  const previous = first.revisions[0];
  if (
    first.currentRevision !== p.revision ||
    previous?.revision !== p.revision - 1
  )
    throw Error(
      "Payout changed or revision unavailable. Reopen the proposal to review it.",
    );
  const before = revisionFields(previous),
    after = revisionFields(p);
  for (const [label, value] of Object.entries(after)) {
    if (
      before[label] === value &&
      !(label === "Purpose" && previous.description !== p.description)
    )
      continue;
    const item = node("div", "");
    item.append(
      node("strong", label),
      node(
        "p",
        "Was: " +
          (label === "Purpose" && !previous.description
            ? "(empty)"
            : before[label]),
      ),
      node(
        "p",
        "Now: " + (label === "Purpose" && !p.description ? "(empty)" : value),
      ),
    );
    changes.append(item);
  }
  if (!changes.children.length)
    changes.append(
      node(
        "p",
        "The payment terms are unchanged. Any earlier approval no longer applies.",
      ),
    );
  function appendPage(page) {
    for (const revision of page.revisions) {
      const item = node("details", "");
      item.append(
        node(
          "summary",
          "Revision " +
            revision.revision +
            " · " +
            new Date(revision.recorded).toLocaleString(),
        ),
      );
      const fields = node("dl", "");
      for (const [name, value] of Object.entries({
        ...revisionFields(revision),
        "Approval recorded": revision.approvedAt
          ? new Date(revision.approvedAt).toLocaleString()
          : "None",
      }))
        fields.append(node("dt", name), node("dd", value));
      item.append(fields);
      list.append(item);
    }
    more.hidden = page.next === null;
    more.disabled = false;
    more.onclick = async () => {
      more.disabled = true;
      message.textContent = "Loading…";
      try {
        const older = await request(path + "/revisions?before=" + page.next);
        if (version !== payoutSequence) return;
        if (older.currentRevision !== p.revision) {
          $("confirm").disabled = true;
          message.textContent =
            "A newer revision exists. Close and reopen the proposal.";
          return;
        }
        message.textContent = "";
        appendPage(older);
      } catch (error) {
        if (version === payoutSequence) {
          message.textContent = error.message;
          more.disabled = false;
        }
      }
    };
  }
  appendPage(first);
}
async function reviewPayout(id, route) {
  const version = ++payoutSequence;
  const path = "/v1/payouts/" + id;
  const p = await request(path);
  const previous =
    p.revision > 1
      ? await request(path + "/revisions?before=" + p.revision)
      : null;
  if (version !== payoutSequence) return;
  showRevisions(path, p, previous, version);
  const editing = route === "revise",
    dialog = $("payout");
  $("terms").replaceChildren();
  for (const [label, value] of Object.entries({
    Reference: p.reference,
    Revision: String(p.revision),
    Purpose: p.description || "Unspecified",
    Recipient: p.recipient,
    Amount: amount(p.amount) + " " + p.mint,
    "Fee ceiling": amount(p.feeCeiling) + " " + p.mint,
    "Single limit": amount(p.single_limit),
    "24-hour limit": amount(p.daily_limit),
    Expires: new Date(p.expiry).toLocaleString(),
    Status:
      !p.current && ["Draft", "Approved"].includes(p.state)
        ? p.state + " · Expired"
        : p.state,
    Credentials: !["Draft", "Approved"].includes(p.state)
      ? "Review closed"
      : !p.creatorActive
        ? "Creator inactive · submit a new payout with an active key"
        : !p.approverActive
          ? "Approver inactive · awaiting return to draft"
          : "Active",
    "Proposed by": p.agentProposed ? "Agent" : "Operator",
    Policy: p.allowed ? "Within limits" : "Limit exceeded",
  }))
    $("terms").append(node("dt", label), node("dd", value));
  $("edit-terms").hidden = !editing;
  $("new-amount").disabled = !editing;
  $("new-amount").value = p.amount;
  $("new-purpose").value = p.description;
  $("back").onclick = () => dialog.close();
  const confirm = $("confirm");
  confirm.hidden = route === "details";
  const stopping = route === "reject" || route === "withdraw";
  $("stop-warning").hidden = !stopping;
  $("payout-title").textContent = stopping
    ? route === "reject"
      ? "Reject payout?"
      : "Withdraw payout?"
    : "Review payout";
  const editable = ["Draft", "Approved"].includes(p.state);
  confirm.disabled = stopping
    ? route === "reject"
      ? p.state !== "Draft"
      : !editable
    : editing
      ? !editable
      : !p.creatorActive ||
        !p.approverActive ||
        !p.allowed ||
        !p.current ||
        (route === "approve" ? p.state !== "Draft" : p.state !== "Approved");
  confirm.textContent = stopping
    ? (route === "reject" ? "Reject" : "Withdraw") + " revision " + p.revision
    : editing
      ? "Save new draft"
      : route === "approve"
        ? "Approve revision " + p.revision
        : "Simulate payout";
  $("decision").onsubmit = (e) => {
    e.preventDefault();
    if (route === "details" || confirm.disabled) return;
    confirm.disabled = true;
    const body = { reviewHash: p.reviewHash };
    if (stopping) body.expectedState = p.state;
    if (editing)
      body.terms = {
        reference: p.reference,
        amount: $("new-amount").value,
        description: $("new-purpose").value,
        mint: p.mint,
        recipient: p.recipient,
        expiry: new Date(Date.now() + 86400000).toISOString(),
      };
    dialog.close();
    run(async () => {
      await request(path + "/" + route, body);
      await refresh();
    });
  };
  dialog.showModal();
  dialog.scrollTop = 0;
}

const auditLabels = new Map(
  Object.entries({
    "/v1/invoices": "Invoice drafted",
    "/v1/invoices/:id/payment-requests": "Checkout link issued",
    "/v1/invoices/:id/payment-requests/:linkId/revoke": "Checkout link revoked",
    "/v1/invoices/:id/payment-requests/:linkId/rotate":
      "Checkout link replaced",
    "/v1/invoices/:id/payment-requests/:linkId/recover":
      "Checkout link retrieved",
    "/v1/invoices/:id/cancel": "Invoice cancelled",
    "/checkout/:token/payments": "Checkout simulation requested",
    "/v1/payouts": "Payout drafted",
    "/v1/payouts/:id/revise": "Payout revised",
    "/v1/payouts/:id/reject": "Payout rejected",
    "/v1/payouts/:id/withdraw": "Payout withdrawn",
    "/v1/payouts/:id/approve": "Payout approved",
    "/v1/payouts/:id/prepare": "Payout simulation requested",
    "/v1/organization/freeze": "Freeze setting changed",
    "mock.completed": "Simulation completed",
    "agent.budget_changed": "Agent proposal budget changed",
    "credential.issued": "Credential issued",
    "credential.rotated": "Credential rotated",
    "credential.revoked": "Credential revoked",
    "payout.credential_inactive": "Inactive credential · returned to draft",
    "payout.credential_review_required":
      "Approval reset after credential change",
    "restore.reconciled": "Restored workspace reconciled",
    "payout.review_required": "Payout returned for review",
  }),
);
function auditItem(event) {
  const item = node("li", "");
  const label =
    event.frozen === null
      ? (auditLabels.get(event.event) ?? event.event)
      : event.frozen
        ? "Workspace frozen"
        : "Workspace unfrozen";
  item.append(node("strong", label));
  const stamp = node("time", new Date(event.recorded).toLocaleString());
  stamp.dateTime = event.recorded;
  item.append(stamp);
  const summary = [
    event.reference,
    event.revision && "Revision " + event.revision,
    event.state,
  ].filter(Boolean);
  if (summary.length) item.append(node("p", summary.join(" · ")));
  const details = node("details", "");
  details.append(node("summary", "Event details"));
  const fields = node("dl", "");
  for (const [name, value] of Object.entries({
    "Event ID": event.id,
    "UTC time": event.recorded,
    "Order ID": event.orderId,
    "Subject ID": event.subject,
    [event.event === "/checkout/:token/payments"
      ? "Checkout link ID"
      : "Actor ID"]: event.actor,
    "Key generation": event.credentialGeneration,
    "Request ID": event.correlationId,
  })) {
    if (value !== null)
      fields.append(node("dt", name), node("dd", String(value)));
  }
  details.append(fields);
  item.append(details);
  return item;
}
let policyView;
function policyItem(policy) {
  const item = node("li", "");
  const label =
    policy.version === 0 ? "Original defaults" : "Version " + policy.version;
  item.append(
    node("strong", label + (policy.requestLimit === 0 ? " · Paused" : "")),
  );
  if (policy.recorded)
    item.append(node("time", new Date(policy.recorded).toLocaleString()));
  const list = node("dl", "");
  let changes = 0;
  for (const [field, title] of [
    ["singleLimit", "Per proposal"],
    ["dailyLimit", "Amount per 24h"],
    ["requestLimit", "Requests per 24h"],
  ]) {
    const format = (value) =>
      field === "requestLimit" ? String(value) : amount(value);
    const changed = policy.previous && policy.previous[field] !== policy[field];
    const line = node(
      "dd",
      (changed ? format(policy.previous[field]) + " → " : "") +
        format(policy[field]),
    );
    if (changed) {
      line.className = "policy-change";
      changes++;
    }
    list.append(node("dt", title), line);
  }
  item.append(list);
  if (policy.previous && !changes)
    item.append(node("small", "Limits unchanged"));
  return item;
}
async function loadPolicies(view) {
  const more = $("policy-more");
  more.disabled = true;
  $("policy-error").hidden = true;
  try {
    const page = await request(
      "/v1/reports/agent-policies?limit=10" +
        (view.next ? "&before=" + view.next : ""),
    );
    if (view !== policyView) return;
    $("policy-list").append(...page.versions.map(policyItem));
    view.versions.push(...page.versions);
    view.next = page.next;
    $("policy-count").textContent =
      view.versions.length + " loaded · Newest first";
    $("policy-save").disabled = false;
    more.hidden = page.next === null;
    more.textContent = "Load older versions";
  } catch (error) {
    if (view !== policyView) return;
    $("policy-count").textContent = view.versions.length + " loaded";
    $("policy-error").textContent =
      "Could not load policy history. " + error.message;
    $("policy-error").hidden = false;
    more.hidden = false;
    more.textContent = "Retry";
  } finally {
    if (view === policyView) more.disabled = false;
  }
}
$("policy-open").onclick = () => {
  policyView = { versions: [], next: null };
  $("policy-list").replaceChildren();
  $("policy-count").textContent = "Loading policies…";
  $("policy-more").hidden = true;
  $("policy-save").disabled = true;
  $("policy-dialog").showModal();
  loadPolicies(policyView);
};
$("policy-more").onclick = () => loadPolicies(policyView);
$("policy-dialog").onclose = () => {
  policyView = undefined;
};
$("policy-save").onclick = () =>
  download(
    new Blob(
      [
        JSON.stringify(
          { mint: "MOCK_USD", units: "atomic", ...policyView },
          null,
          2,
        ),
      ],
      { type: "application/json" },
    ),
    "agent-policies.json",
  );
let historyView;
function openHistory(order) {
  $("history-title").textContent = order
    ? "History · " + order.kind + " " + order.reference
    : "Workspace audit log";
  $("history-id").value = "";
  $("history-dialog").showModal();
  startHistory(order?.id);
}
function startHistory(orderId) {
  const correlationId = $("history-id").value.trim();
  historyView = { orderId, correlationId, events: [], next: null };
  $("history-events").replaceChildren();
  $("history-save").disabled = true;
  $("history-count").textContent = "Loading events…";
  loadHistory(historyView);
}
async function loadHistory(view) {
  const params = new URLSearchParams({ limit: "20" });
  if (view.orderId) params.set("orderId", view.orderId);
  if (view.correlationId) params.set("correlationId", view.correlationId);
  if (view.next) params.set("before", view.next);
  $("history-more").disabled = true;
  $("history-error").hidden = true;
  try {
    const { events, next } = await request("/v1/reports/audit?" + params);
    if (historyView !== view) return;
    view.next = next;
    view.events.push(...events);
    $("history-events").append(...events.map(auditItem));
    $("history-count").textContent = view.events.length
      ? view.events.length + " loaded · Newest first"
      : "No matching events.";
    $("history-save").disabled = !view.events.length;
    $("history-more").hidden = !next;
    $("history-more").textContent = "Load older events";
  } catch (error) {
    if (historyView !== view) return;
    $("history-count").textContent = view.events.length + " loaded";
    $("history-error").textContent =
      "Could not load events. Check the request ID or retry. " + error.message;
    $("history-error").hidden = false;
    $("history-more").hidden = false;
    $("history-more").textContent = "Retry";
  } finally {
    if (historyView === view) $("history-more").disabled = false;
  }
}
$("workspace-history").onclick = () => openHistory();
$("history-close").onclick = () => $("history-dialog").close();
$("history-dialog").onclose = () => {
  historyView = undefined;
  $("history-events").replaceChildren();
};
$("history-search").onsubmit = (e) => {
  e.preventDefault();
  startHistory(historyView.orderId);
};
$("history-reset").onclick = () => {
  $("history-id").value = "";
  startHistory(historyView.orderId);
};
$("history-more").onclick = () => loadHistory(historyView);
$("history-save").onclick = () => {
  const snapshot = {
    network: "mock",
    exportedAt: new Date().toISOString(),
    ...historyView,
  };
  download(
    new Blob([JSON.stringify(snapshot, null, 2) + "\n"], {
      type: "application/json",
    }),
    "solvahana-audit.json",
  );
};

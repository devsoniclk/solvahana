# SolVahana

**Developer preview v0.25.0** · [Five-minute integration](QUICKSTART.md) · [REST API](openapi.yaml) · [Node SDK and MCP](sdk/README.md) · [Release notes](CHANGELOG.md)

[Apache 2.0](LICENSE) · [Third-party notices](THIRD_PARTY_NOTICES.md) · [Contributing](CONTRIBUTING.md) · [Security](SECURITY.md)

Local payment workflow simulator. The [production release plan](RELEASE.md) tracks remaining work. No real wallet, token, provider credential or customer data belongs here.

## Run locally

Use Node 24 LTS and npm. From the repository root run `npm ci`, then `npm run dev`. Open http://127.0.0.1:3400. The first local boot creates a persistent embedded PostgreSQL database, a checkout secret and three sandbox keys in the ignored .local directory. Keep that directory private.

1. Connect using the operator value from `.local/keys.json`. Select **New payment**, choose **Invoice** and enter reference INV-1. Enter 1 MOCK_USD or 1000000 atomic units for the same amount. The preview shows the conversion before you create a draft.
2. Choose **Issue link** and open the private checkout. Use **More** on an order to see additional actions and history. After refresh, use **Show link** to recover it. The link is a private capability. Simulate payment and refresh the dashboard after three seconds. Simulated entries never count as verified settlement.
3. Create a payout. In a separate tab connect with the approver key, review the draft and approve it. Refresh the operator tab and simulate. The approver can also freeze or unfreeze the workspace. Existing queued simulations continue.
4. Use the auditor key for read-only reports. Keys expire after 30 days. To provision a separate sandbox tenant run `SOLVAHANA_NETWORK=mock npm start -- --provision` with the local server stopped. The command prints new credentials once.

## Cash flow in 0.25.0

On Overview, select 7 or 30 days. Choose a bar or use the arrow keys to inspect exact daily values. Green shows incoming payments and purple shows outgoing payments on a shared scale. Net change equals incoming minus outgoing. These simulations have no real monetary value.

Select a day with activity and choose **View payments** to see its completed invoices and payouts. In Payments, **Completed on (UTC)** can be combined with an exact reference. Choosing a queue clears the date and choosing a date clears the queue. The orders API accepts `completedOn=YYYY-MM-DD` with the same UTC boundaries as the chart. Results reflect the latest records at query time.

**Received** shows when your browser received the last valid report in UTC. **Refresh cash flow** reloads only this panel. If the report fails, the dashboard hides the totals and download until a successful retry.

In the 7-day view, open **Compare with previous 7 days** to see each previous total and the signed difference (current minus previous) in MOCK_USD. The current period includes today so far. The previous period covers seven complete UTC days. The 30-day view uses all available history and has no comparison.

Select **Daily breakdown** to inspect the chart as a table. **Save CSV** downloads the displayed period without a new API request. The file includes one row per UTC completion date, including days with no payments. Incoming, outgoing and signed net amounts are in MOCK_USD with six decimal places. Import the amount columns as text to preserve every digit in spreadsheet software. Today is partial until midnight UTC.

Use **Export CSV** in the sidebar for individual orders filtered by creation date. Use **Save CSV** in Cash flow for daily totals filtered by completion date.

[SDK and MCP](sdk/README.md) users can call `cashFlow` with an auditor credential for the same 7-day or 30-day totals.

GET `/v1/reports/cash-flow` requires `reports:read`. It returns 30 consecutive UTC dates ending today, oldest first, with incoming and outgoing atomic amounts as strings. Only consistent, completed payments count. The chart uses the payment completion date. CSV filters use order creation dates, so the two views can differ for orders completed later.

## Keep the simulation running during a macOS login

Stop the foreground server with Ctrl+C first. From a logged-in macOS desktop session, run these commands in the checkout.

```sh
npm run build
npm run session -- start
npm run session -- status
```

The first start registers a launchd job for this checkout and checks that the job owns the listener and passes `/ready`. Repeating start checks the existing job. Open http://127.0.0.1:3400. To use another port, append it to both start and status, for example `npm run session -- start 3410`. Only one job runs per checkout.

The job runs independently of the terminal and T3. macOS throttles crash restarts to roughly one every ten seconds. Logout ends the session. Start it again after signing in. The job uses the embedded mock database and default settings with a clean environment. Shell secrets, metrics tokens and custom worker settings do not carry over.

Run `npm run session -- stop` before offline commands, moving the checkout, changing ports or rebuilding. This unloads the job and waits for shutdown. If startup fails, stop the job and run `npm run dev` in the foreground for diagnostics.

To test supervision on macOS after building, run `node scripts/test-session.mjs`. It starts a separate temporary simulation, force-stops its process, verifies relaunch and removes the test job.

## Recover an agent proposal in 0.24.0

If a draft submission times out, call GET `/v1/agent/proposals/status` with the original agent credential and `Idempotency-Key` header. The [SDK and MCP example](sdk/README.md) shows how to recover the ID and check the current draft state. Lookups consume no proposal budget. An `Unknown` result can include a request still in flight. Keep the original key and inputs for any retry.

## Recover a lost dashboard response in 0.23.0

If an authenticated write times out or loses its response, the dashboard checks the original request once. **Check status** repeats only the read. Keep the tab open while checking. Dismissing the notice or leaving the page discards the in-memory check. For a recorded link issuance, use **Show link** on the open invoice.

API clients with `reports:read` can GET `/v1/mutations/status` using the same credential and original `Idempotency-Key` header. Keep a distinct key for each logical write. The result is scoped to that credential.

- `Committed` returns the original result ID. Check the payment record separately for simulation progress.
- `Unknown` means the API found no committed record at check time. The original request could still arrive. Check again and reconcile activity before retrying with the identical method, route, body and key.

The endpoint returns no checkout URL. Public checkout and proposal-only agent keys have their own status flows.

## Agent policy history in 0.21.0

Open **Agent proposals → View policy history** to compare configured limits and see when an owner paused or resumed proposals. **Save loaded versions** exports the pages currently displayed as JSON with atomic amounts. A non-null `next` means older versions remain. Reopen the dialog to load newer changes.

GET `/v1/reports/agent-policies` requires `reports:read`. Pass `next` as the exclusive `before` cursor and optionally set `limit` from 1 to 50 (default 10). Each version includes the previous three limits for comparison. Version 0 represents the original defaults and has no recorded timestamp. Use the operations report for effective capacity after workspace limits, freezes and recent usage.

## Workspace agent policies in 0.20.0

Migration 007 preserves the original sandbox limits as version 0. Back up embedded storage and stop all older API processes before upgrading. Older builds ignore the new policy. Follow [Manage sandbox credentials](#manage-sandbox-credentials) for database-owner access and offline CLI setup.

```sh
npm run keys -- budget WORKSPACE_ID
npm run keys -- set-budget WORKSPACE_ID 0 2000000 8000000 12
```

The example expects policy version 0. It permits up to 2 MOCK_USD per proposal, 8 MOCK_USD in a rolling 24 hours and 12 proposals over the same period. Arguments after the workspace UUID are the expected version, single amount, daily amount and request count. Amounts are positive atomic integers. The single amount must fit the daily limit. The original ceilings of 10000000, 50000000 and 100 still apply. Lower workspace payment limits take precedence.

Read `effective.policyVersion` before editing. A stale update fails with `stale_budget_version`. Review the latest values before retrying. Both commands return the effective budget and up to 20 newest policy changes. Every accepted update appends a policy version and an `agent.budget_changed` audit event.

Set the final argument to 0 to pause new agent proposals. Existing drafts remain reviewable, exact retries return the original result and prior usage still counts after resuming. Changing the proposal policy does not cancel existing payouts. Use the workspace freeze to block new payment initiation.

## Agent proposal capacity in 0.19.0

Expand **Agent proposals** under Payment operations to see the shared rolling budget. Agent keys can read GET `/v1/agent/budget`. Report readers receive the same snapshot in `agentBudget` from GET `/v1/reports/operations`.

Use `maxProposal` for the largest draft currently possible in atomic MOCK_USD units. A freeze or exhaustion of either cap sets it to zero. `remaining` tracks unused amount independently of `requestsLeft`. `nextReleaseAt` tells you when the oldest counted draft drops out. It does not guarantee enough capacity for a particular request. Every new draft rechecks the budget under the workspace lock.

## Proposal-only agent API in 0.18.0

Agent keys are opt-in. Follow **Manage sandbox credentials** below and run `npm run keys -- issue WORKSPACE_ID agent`. Use the issued bearer key only with the agent endpoints. Use [createAgent or the separate MCP agent mode](sdk/README.md#proposal-only-mode) to propose drafts and check status. The default reports mode remains read-only.

1. POST `/v1/agent/payouts` with an Idempotency-Key and the standard payout body. Save the returned `id`. Retry with the same key and identical body.
2. GET `/v1/agent/payouts/{id}` with the same credential. Other credentials’ proposals return 404. Check both `state` and `expired`.
3. An approver can inspect the proposal in the dashboard and reject or approve it. An operator must separately prepare an approved payout. To correct terms, reject the draft and propose a new reference.

The sandbox caps each agent proposal at 10,000,000 atomic MOCK_USD units. Across all agent keys in a workspace, the rolling 24-hour caps are 50,000,000 units and 100 proposals. Lower workspace amount limits apply. Successful drafts count even after rejection, expiry or key revocation. Idempotent retries consume no extra budget. Proposal budgets are independent of the spending checks at approval and preparation. A workspace freeze blocks new proposals.

## Payout credential expiry in 0.17.0

When a creator or approver key expires, its unprepared approvals immediately stop reserving the rolling daily limit. The payout review exposes `creatorActive` and `approverActive`. An unassigned approver counts as active for this check.

The worker returns up to 50 affected approvals to Draft per tick, including during a freeze. Each reset adds a revision and a `payout.credential_inactive` audit event. Historical approvals stay visible. After approver expiry, fetch the new review hash and have an active, independent approver review the draft. After creator expiry, reject the old draft and submit a new proposal with an active operator key and a new reference.

Payments already queued continue through simulation and count toward the 24-hour limit.

## Compare payout revisions in 0.16.0

Open **Details** or **Review** on a revised payout to compare its amount, recipient, purpose and expiry with the previous revision. Expand **Earlier revisions** to inspect older terms and historical approval timestamps. A prior approval never authorizes a new revision, even if its terms are unchanged.

GET `/v1/payouts/{id}/revisions` requires `reports:read`. It returns the current revision number and recorded versions in descending order. Pass `next` as `before` until it is null. The default page size is 10 and the maximum is 50. Amounts are atomic decimal strings. Use the current payout detail endpoint for the approval fingerprint and policy limits. Use **History** to see withdrawals, rejections and credential changes.

## Stop a payout in 0.15.0

A separate approver can **Reject** a draft. Only the original creator can **Withdraw** a draft or approved proposal. Both actions remain available during a freeze, after expiry or when a proposal exceeds a limit. Neither can stop a payment once processing begins.

Review the exact terms and state in the confirmation dialog. Both actions permanently set the proposal to `Cancelled`. History distinguishes rejection from withdrawal and preserves any previous approval. Replacing a cancelled proposal requires a new reference and fresh approval.

API clients should GET `/v1/payouts/{id}` and POST the returned `reviewHash` and state as `{"reviewHash":"<fingerprint>","expectedState":"Draft"}` to the same path with `/reject` or `/withdraw` appended. Use `Approved` for withdrawal of an approved proposal. Send an idempotency key. On a 409 response, reload and review the current proposal before deciding again.

## Read performance checks

Run `npm run benchmark:reads` on an idle machine or trigger **Local read benchmark** manually in GitHub Actions. For JSON output alone, build first and run `node build/tests/benchmark.js`. The benchmark starts no network listener and uses a fresh in-memory PGlite database even when database URLs are set. It never needs your workspace credentials.

The fixture has 1,000 invoices, including 200 completed simulations. After 25 warmup reads, 16 simulated client addresses share one auditor credential. The runner schedules 100 requests per second for 10 seconds across order listing, exact reference lookup, volume, worker status and audit history. Every response must pass status and content checks. The existing per-IP limit stays enabled.

Latency is measured from scheduled arrival through response validation. Dispatch lag is reported separately. At most 32 requests can run concurrently. Excess arrivals count as failures. The command exits unsuccessfully if any read fails or if overall or per-route p95 exceeds 500 ms. The regular test suite runs a one-second correctness check and verifies HTTP 429 with a bounded Retry-After value for one client.

Use these results for local regressions only. Fastify injection excludes network, TLS and external providers. The staging target in NFR-008 still requires a separate deployment test.

## Service monitoring in 0.14.0

GET `/metrics` is disabled by default (404). To enable it, supply `SOLVAHANA_METRICS_TOKEN` as 32 random bytes encoded in 64 lowercase hex characters through your secret manager. Generate it separately from backup and workspace keys. Restart the service to enable or rotate the token. The configuration check exposes only the enabled flag.

Use the [Prometheus scrape example](ops/prometheus.example.yml) with the [alert rules](ops/solvahana.rules.yml). Give Prometheus the same token in a restricted credentials file. Use loopback port 3400 for a local service or 3401 for the Compose host mapping. Keep the endpoint private. The examples assume the scraper runs on the same host. Configure an alert receiver separately. The scrape shares the API rate limit.

The [Prometheus text endpoint](https://prometheus.io/docs/instrumenting/exposition_formats/) serves process-wide counters and duration histograms for reads, writes, exports, probes and other responses. Labels contain only fixed groups and HTTP status classes. Scrapes are excluded. Counters reset on restart. The worker health gauge is independent of the database readiness check. Check both during incidents.

Estimate the 95th percentile read duration in seconds over five minutes with this PromQL query. It includes failed reads and response transfer time. A staging load test is still required to evaluate the SRS latency target.

```promql
histogram_quantile(0.95, sum by (le) (rate(solvahana_http_request_duration_seconds_bucket{job="solvahana",group="read"}[5m])))
```

## Reconciliation exports in 0.22.0

Use **Order type** and **Status** together or separately. Select **Needs review** to isolate mismatched records. Select **All time** to clear dates while keeping both filters. After changing a filter, preview again before downloading. The filename identifies the selected dates, type and status.

Both report endpoints accept optional `kind` (invoice or payout) and `state`. For example, GET `/v1/reports/export?kind=payout&state=ReviewRequired` returns only inconsistent payouts. GET `/v1/reports/volume?kind=invoice&state=Processing` counts pending invoices. Expired drafts appear under `Expired`. Only `Simulated` orders contribute to simulated amounts. No matching rows produces a header-only CSV and zero totals.

Choose **Export CSV** and preview the current UTC month, another inclusive date range or all time. Dates select orders by **creation time**. An invoice created in March and simulated in April appears in the March export with its status at preview time. Use the simulation timestamp column for completion dates.

The preview counts all orders and shows completed incoming and outgoing amounts, processing count and records needing review. Download saves the exact previewed file. Changing dates clears the preview. Preview again to include newer changes. Closing the dialog or changing the dates cancels an active preview. The browser retains the complete preview file until it is cleared. Choose narrower periods on devices with limited memory.

The API reads a single database snapshot in batches of 500 orders. It opens a private temporary file and unlinks the name before writing CSV data. Once the database transaction finishes, the API streams the file to the client. The temporary filesystem must support open-file unlinking and have space for the full size of all simultaneous exports. Use a protected temporary volume and monitor free space. For large automated reports, stream the response directly to a file.

With `reports:read`, append `?from=2026-03-01&through=2026-03-31` to either `/v1/reports/export` or `/v1/reports/volume`. Omit both dates for all time. The CSV response includes an `X-Export-Summary` JSON header calculated from the same rows. Incoming and outgoing amounts are atomic decimal strings. A separate volume request reflects the state at the time of that request.

## Checkout progress in 0.11.0

The payer sees the simulated recipient amount, token and network fees, total debit and time remaining. The countdown uses server time. The API still enforces expiry at submission. A freeze pauses new requests while submitted payments continue processing.

After a lost response, the page checks status automatically with GET requests. Only a deliberate retry can send another POST, using the same idempotency key while the page stays open. A delayed payment stays pending until the worker confirms completion. Inconsistent records require merchant review. If the link expires after submission, confirm the outcome with the merchant before starting another request.

## Embedded recovery in 0.10.0

Check an encrypted archive while the simulation is running with `npm run --silent recovery -- verify ARCHIVE_PATH`. The [verification guide](RECOVERY.md#verify-an-archive-without-stopping-the-service) covers key setup, temporary storage and exit codes.

Follow the [offline backup and restore guide](RECOVERY.md) to save an encrypted sandbox archive, rehearse recovery in a fresh checkout and reconcile payments before the worker resumes. The recovery command only supports embedded storage.

## Validate configuration in 0.9.0

Run `SOLVAHANA_NETWORK=mock npm run config:check` to compile and validate the current environment. After a build, use `node --env-file=.env.example build/services/api/main.js --check-config` to check the [example settings](.env.example). Existing environment variables take precedence. Remove `--check-config` to start with those settings.

The check prints only network, storage mode, bind address, port and worker timings. It exits before opening a database, taking a lock, migrating or provisioning. It does not verify database reachability, filesystem permissions or port availability. Check `/ready` after startup.

- Embedded mode requires both `DATABASE_URL` and `CHECKOUT_SECRET` unset. Unset any exported Compose checkout secret before returning to embedded mode. The service manages its own local secret.
- PostgreSQL mode requires a PostgreSQL URL with host and database name, and a checkout secret for API startup. Owner key management does not require that secret.
- `PORT` accepts 1–65535 and defaults to 3400. Only `CONTAINER=mock` binds all interfaces. Container mode requires PostgreSQL and the internal port 3400. Keep the published port on loopback.
- `SOLVAHANA_POLL_MS` accepts 1000–60000 and defaults to 2500. Worker readiness goes stale after three intervals or 15 seconds, whichever is longer. A pending payment becomes delayed after two intervals rounded up to whole seconds or 30 seconds, whichever is longer.

## Manage sandbox credentials

In the dashboard, **My access** displays your workspace, credential ID, generation, permissions and expiry. GET `/v1/access` returns the same metadata. It never returns a key or verifier. A rejected credential ends dashboard access on the next authenticated request.

Only the database owner should run the commands below. They use local database access and require no dashboard secret. Back up the database before upgrading. Run `npm run build` after updating the source. For embedded PostgreSQL, stop the server before running any command and restart with `npm run dev` afterwards. With a standalone sandbox database, set DATABASE_URL for the same workspace. Never point the CLI at a production database.

```sh
npm run keys -- list
npm run keys -- issue WORKSPACE_ID auditor
npm run keys -- rotate WORKSPACE_ID CREDENTIAL_ID GENERATION
npm run keys -- revoke WORKSPACE_ID CREDENTIAL_ID GENERATION
```

Replace the placeholders with UUIDs and the generation from the latest listing. Each example is independent. Roles are operator, approver, auditor and agent. Issue creates a distinct identity. Rotate preserves the credential ID, permissions, draft ownership and retry history, replaces the secret and starts a new 30-day term. Rotate also works after expiry. Revoke permanently disables that identity. Revoked credentials cannot be renewed. For a departing operator, review outstanding drafts before revoking because only their original creator can edit them. Issue a replacement before retiring the last member of a role.

Rotation and revocation return affected approved payouts to Draft with a new revision. A separate approver must review the new revision. Completed payments and already queued simulations are unaffected. The audit report records each change and each payout reset. CLI actions use a null actor because the database owner operates outside the dashboard.

Issue and rotate print a path to a new owner-only JSON file in `.local/issued/`. Read the **key** field once, move it to your secret manager and remove the delivery file. The original `.local/keys.json` is a first-boot snapshot and remains unchanged. Discard retired secrets. The CLI never prints the replacement secret. In Compose use `docker compose exec api node build/services/api/main.js --keys list` and the same arguments for mutations. Retrieve new files from the printed path inside the container before replacing it.

The embedded database uses a persistent `.local/database.lock/` directory. Node's built-in SQLite module holds an exclusive operating system lock on an empty guard database inside it. Payment data stays in PGlite. Use a local filesystem. Never move or delete the directory while the service or an offline command may be active.

After sign-in, the dashboard marks interrupted report refreshes as stale and retries reads after 5, 10, 20, 40 and then 60 seconds. Rate limits trigger a 60-second wait. Refresh manually to check sooner. This retry loop never resubmits payments.

After an abrupt exit, run `npm run dev` again. The OS releases ownership automatically. A restore hold still requires reconciliation. If upgrading from the older PID file, stop the old service cleanly first. If a regular file remains at `.local/database.lock`, verify that no process is using the database before moving the stale file aside. Older releases cannot start against the new lock directory.

## PostgreSQL and Docker Compose

Generate independent random configuration values in a private shell. Keep the same values for later restarts.

```sh
export PG_PASSWORD="$(openssl rand -hex 32)"
export CHECKOUT_SECRET="$(node -p "require('node:crypto').randomBytes(32).toString('base64url')")"
docker compose up -d --build
docker compose exec api node build/services/api/main.js --provision
```

Open http://127.0.0.1:3401. Provision once per new organization. Docker uses a separate volume. The Compose configuration is for local testing only. For standalone PostgreSQL use an empty, dedicated sandbox database and supply DATABASE_URL, CHECKOUT_SECRET and SOLVAHANA_NETWORK=mock before running npm start after a build.

## Checks and API

See the [OpenAPI route contract](openapi.yaml).

Run `npm test` for compilation and integration checks. Set TEST_DATABASE_URL only to a disposable PostgreSQL database. Tests write fixtures and attempt audit deletion. Run `npm audit --audit-level=high` separately.

Send a Bearer key to /v1 routes and an Idempotency-Key of 8–128 letters, digits, underscores, dots or hyphens on POST. Retry with identical route, key and body. POST /v1/invoices and /v1/payouts accept the following JSON with a future UTC expiry.

```json
{"reference":"INV-1","amount":"1000000","mint":"MOCK_USD","recipient":"mock-merchant","expiry":"2030-01-01T00:00:00Z"}
```

### Read-only integrations in 0.8.0

The [Node.js SDK and MCP server](sdk/README.md) expose simulated order lookup, queue health, volume reports and paginated audit history by order or request ID. Use a dedicated auditor key. Both run locally and reject credentials with additional scopes. The separate proposal mode requires an agent-only key. Both modes support [bounded retries and structured errors](sdk/README.md#retries-and-errors). Draft retries reuse the original idempotency key and body. Run `npm test` to exercise the SDK and MCP transport against a disposable API.

### Worker health and payment queues in 0.7.0

The dashboard shows the simulation worker’s last successful check. Select **pending**, **delayed** or **need review** to inspect orders across the workspace. Use the search form to narrow a queue by exact reference. Pages contain 25 orders. Refresh from the first page when reconciling a changing queue.

By default, delayed payments have been pending for at least 30 seconds. Check worker health and order history before acting. For a mismatch, preserve the history and reconciliation export, investigate the missing or unexpected payment or completion, and consider freezing the workspace. Do not resubmit an unresolved payment. Queue filters provide read-only order inspection.

GET `/ready` returns 503 if the database check fails, the worker has yet to succeed, the latest tick failed, the worker stopped or the configured stale window has elapsed since success. A successful tick restores worker health. The worker checks every 2.5 seconds by default. Health is process-local and resets on restart. These thresholds are simulation defaults.

With `reports:read`, GET `/v1/reports/operations` returns worker status and tenant queue counts as decimal strings, plus the oldest pending timestamp. GET `/v1/reports/orders?queue=review&limit=25` returns flagged orders with a reason. Other queues are `pending` and `delayed`. Keep filters unchanged and pass the returned `next` UUID as `before` until `next` is null. The API defaults to 100 orders per page.

### Audit history in 0.6.0

Open **Audit log** for the workspace or **History** on an invoice or payout. The timeline includes related checkout links and payments. Expand an event for its UTC timestamp, actor and request identifiers. The Find field accepts the UUID from the original successful mutation’s X-Request-ID response header. A retry with the same idempotency key creates no additional event. Rejected requests are outside this business event log.

**Save loaded events** downloads only the displayed pages as JSON. A non-null next value means older events remain. Load more before saving if needed. Treat audit exports as private workspace data.

GET `/v1/reports/audit` requires `reports:read`. Optional query parameters are `orderId`, `correlationId`, `limit` (1–100, default 100) and `before`. Pass the X-Next-Cursor response header as the next request’s before value, keeping the same filters. IDs are decimal strings. Newest entries come first. Omit before to refresh.

Migration 006 preserves existing audit rows. New events capture order state and revision, freeze decisions and credential generation where applicable. Older events have nulls for missing snapshots. Checkout actors are link IDs. Worker and owner CLI actions have no authenticated API actor. No bearer keys, checkout URLs, request bodies or business notes are exported. Stop old processes and back up the database before upgrading.

### Simulation receipts and reconciliation in 0.4.0

Use an operator key to open **View status** or **Receipt** on a payment row. **Save JSON** downloads the current snapshot. The payment ID links the JSON to the CSV, even when an invoice and a payout share a reference. The API uses GET `/v1/payments/{id}` with `payments:read`. No signatures or provider identifiers are invented.

The workspace totals cover all references. Incoming and outgoing values count completed simulations once in their respective directions. Their sum is gross simulated activity. Processing and inconsistent records are excluded. Verified principal and earned fees remain zero. The dashboard search only filters the activity table.

CSV keeps the first eight fields and appends payment ID, revision, order creation time, initiation time, simulation time, lamport fee and verification flag. Timestamps are UTC. Import atomic amounts and identifiers as text to avoid spreadsheet rounding. The export requires `reports:read` and covers the entire workspace.

If a row shows `ReviewRequired`, the order state and payment record disagree. Keep the original records, freeze new activity and investigate the IDs against the audit history before resuming. The worker skips mismatched records. Migration 004 protects payment terms and completion records. Stop prior processes and back up the database before upgrading.

### Checkout recovery in 0.3.0

Find an older order using the exact reference in the dashboard or GET `/v1/reports/orders?reference=INV-1`. An operator with invoice write access can also GET `/v1/invoices/{id}` to retrieve the active `linkId`. This identifier alone cannot open checkout.

POST `{}` with a distinct idempotency key to `/v1/invoices/{id}/payment-requests/{linkId}/{action}`.

| Action | Dashboard | Result |
| --- | --- | --- |
| recover | Show link | Returns the same private URL. Anyone with that URL can use it. |
| rotate | Replace link | Immediately invalidates the old URL and returns a replacement. |
| revoke | Revoke link | Invalidates the URL and returns the invoice to Draft. A new link may be issued later. |

Only open, unexpired invoices qualify. During a freeze, operators can revoke links and cancel invoices. Refresh after a conflict to see the current state. Retrying a previous issuance cannot recover a retired capability. Keep checkout URLs out of tickets and logs. Back up the database before migration 003 and stop all previous API processes before upgrading.

**Payout API change in 0.2.0.** GET /v1/payouts/{id} and review the exact amount, recipient, purpose, expiry, fee ceiling and limits. Send `{"reviewHash":"<returned fingerprint>"}` to the approve and prepare subpaths with the appropriate separate credentials. Empty bodies are rejected. A 409 requires a fresh review. Never automatically approve a replacement fingerprint.

The original creator can POST `{"reviewHash":"<returned fingerprint>","terms":{...}}` to /v1/payouts/{id}/revise using all draft fields and the original reference. The revision returns to Draft. On upgrade, pending approvals from version 0.1 return to Draft for fresh review. Back up the database before upgrading. Keep old clients offline during migration.

Use the returned id for GET or POST a JSON object {} to the invoice payment-requests or cancel subpath. GET /checkout/{token} reads the link. POST /checkout/{token}/payments accepts only {"simulate":true}. GET /v1/payments/{id} reads the resulting record. Read /v1/reports/orders, /volume, /audit and /export under the same reports prefix. POST /v1/organization/freeze takes {"frozen":true} or false. Public probes are /health and /ready.

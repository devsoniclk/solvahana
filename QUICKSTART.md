# First integration in five minutes

SolVahana v0.25.0 is a local simulation. Use fictitious records only. It has no real wallet, settlement or provider integration. Use Node.js 24 LTS and npm.

## 1. Start a sandbox

```sh
git clone --branch v0.25.0 https://github.com/devsoniclk/solvahana.git
cd solvahana
npm ci
npm run dev
```

The GitLab mirror is https://gitlab.com/lakshitha.dananjaya.org/solvahana.git. Open http://127.0.0.1:3400. The server creates sandbox credentials in the ignored local data directory. Keep them private. Leave this terminal running.

## 2. Read your first report

In a second terminal in the same checkout, run the following POSIX shell commands. They pass the auditor key to one local process without printing it.

```sh
curl -fsS http://127.0.0.1:3400/ready
SOLVAHANA_AUDITOR_KEY="$(node -p 'require("./.local/keys.json").auditor')" node examples/reports.mjs
```

Expect a ready response and a report with zero returned orders on a fresh database. To try a nonempty result, sign in locally as the operator, create a mock invoice and rerun the report. Keep atomic amounts as strings. One MOCK_USD equals 1000000 units.

## 3. Use the SDK in another Node project

Run in the consuming project on the same computer. The package is distributed as a release archive. No npm registry account is needed.

```sh
npm install https://github.com/devsoniclk/solvahana/releases/download/v0.25.0/solvahana-reports-0.10.0.tgz
```

Save this as `reports.mjs`. Inject the auditor key into the process environment using your local secret manager and run `node reports.mjs`.

```js
import { createReports } from "@solvahana/reports";
const reports = createReports({ key: process.env.SOLVAHANA_AUDITOR_KEY });
const page = await reports.orders({ limit: 10 });
console.log(page.orders.length);
if (page.next) {
  const older = await reports.orders({ limit: 10, before: page.next });
  console.log(older.orders.length);
}
```

The client uses loopback. Pass a numeric `port` for a custom local port. If access fails, check that the credential is active and has exactly `reports:read`. An operator credential is rejected. For direct HTTP calls, use a Bearer credential and a stable Idempotency-Key for each distinct write. Never expose credentials in browser bundles.

See the [OpenAPI contract](openapi.yaml), [SDK and MCP guide](sdk/README.md) and [recovery guide](RECOVERY.md).

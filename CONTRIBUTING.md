# Contributing

Use GitHub pull requests or GitLab merge requests. Start from main on a topic branch. Describe the user problem, scope and test evidence. Report security issues [privately](SECURITY.md).

Use Node.js 24 LTS. Run `npm ci`, `npm test` and `npm audit --audit-level=high`. Leave TEST_DATABASE_URL unset unless using a disposable database. Run `npm run dev` for a local simulation. Include regression tests for behavior changes and update the API contract, SDK and documentation together.

Before releasing the SDK, run `npm run build && node --test tests/sdk-package.test.mjs`. This check also runs during `npm test`. It packs the SDK, verifies the file list, installs it offline into a temporary consumer project and checks the JavaScript exports and both MCP modes. The installed SDK and MCP commands use an in-memory API on loopback with synthetic credentials. The cross-client replay check verifies that a JavaScript proposal retried through MCP creates one draft, consumes its amount once and stays unapproved. Update the file list deliberately when adding a runtime module.

Keep mock data synthetic. Do not commit credentials, local storage, build output or third-party code without provenance and required notices. Refresh the inventory with `node scripts/notices.mjs` after dependency changes. Contributions are under Apache-2.0. Only submit work you are authorized to license.

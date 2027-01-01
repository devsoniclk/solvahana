# Contributing

Use GitHub pull requests or GitLab merge requests. Start from main on a topic branch. Describe the user problem, scope and test evidence. Report security issues [privately](SECURITY.md).

Use Node.js 24 LTS. Run `npm ci`, `npm test` and `npm audit --audit-level=high`. Leave TEST_DATABASE_URL unset unless using a disposable database. Run `npm run dev` for a local simulation. Include regression tests for behavior changes and update the API contract, SDK and documentation together.

Keep mock data synthetic. Do not commit credentials, local storage, build output or third-party code without provenance and required notices. Refresh the inventory with `node scripts/notices.mjs` after dependency changes. Contributions are under Apache-2.0. Only submit work you are authorized to license.

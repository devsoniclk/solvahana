import { promisify } from "node:util";
import { randomUUID } from "node:crypto";
import { issueCredential } from "../build/services/api/credentials.js";
import { api } from "../build/services/api/api.js";
import {
  database,
  migrate,
  provision,
} from "../build/services/api/database.js";
import assert from "node:assert/strict";
import { execFile, execFileSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

test("release archive installs offline and exposes the SDK and both MCP modes", async (t) => {
  const cwd = mkdtempSync(join(tmpdir(), "solvahana-consumer-"));
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  const npm = (args, input) =>
    execFileSync(
      process.env.npm_execpath ? process.execPath : "npm",
      process.env.npm_execpath ? [process.env.npm_execpath, ...args] : args,
      {
        cwd,
        input,
        encoding: "utf8",
        timeout: 30000,
        env: {
          PATH: process.env.PATH,
          HOME: cwd,
          npm_config_cache: join(cwd, "cache"),
          npm_config_offline: "true",
          npm_config_ignore_scripts: "true",
          SOLVAHANA_AUDITOR_KEY: "fixture",
          SOLVAHANA_AGENT_KEY: "fixture",
        },
      },
    );
  const source = fileURLToPath(new URL("../sdk/", import.meta.url));
  const [archive] = JSON.parse(npm(["pack", source, "--json"]));
  assert.equal(archive.name, "@solvahana/reports");
  assert.deepEqual(archive.files.map((f) => f.path).sort(), [
    "LICENSE",
    "README.md",
    "index.js",
    "mcp.js",
    "package.json",
    "transport.js",
  ]);
  writeFileSync(
    join(cwd, "package.json"),
    JSON.stringify({
      private: true,
      scripts: { mcp: "solvahana-reports" },
    }),
  );
  npm(["install", "--no-audit", "--no-fund", "./" + archive.filename]);
  const input = [
    {
      id: 1,
      method: "initialize",
      params: {
        protocolVersion: "2025-06-18",
        capabilities: {},
        clientInfo: { name: "consumer", version: "1" },
      },
    },
    { method: "notifications/initialized" },
    { id: 2, method: "tools/list" },
  ]
    .map((msg) => JSON.stringify({ jsonrpc: "2.0", ...msg }) + "\n")
    .join("");
  const names = [];
  for (const mode of ["reports", "agent"]) {
    const output = npm(
      [
        "run",
        "--silent",
        "mcp",
        ...(mode === "agent" ? ["--", "--agent"] : []),
      ],
      input,
    );
    const [init, list] = output
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line));
    assert.deepEqual(init.result.serverInfo, {
      name: "solvahana-" + mode,
      version: archive.version,
    });
    assert.ok(list.result.tools.length);
    names.push(list.result.tools.map((tool) => tool.name));
  }
  assert.ok(names[0].every((name) => !names[1].includes(name)));

  await t.test(
    "installed clients read precise amounts from an isolated sandbox",
    async (t) => {
      const db = await database();
      t.after(() => db.close());
      await migrate(db);
      const keys = await provision(db, "Package test");
      const app = await api(db, randomUUID());
      t.after(() => app.close());
      const methods = [];
      app.addHook("onRequest", async (req) => {
        methods.push(req.method);
      });
      const response = await app.inject({
        method: "POST",
        url: "/v1/invoices",
        headers: {
          authorization: "Bearer " + keys.operator,
          "idempotency-key": randomUUID(),
        },
        payload: {
          reference: "SDK-PACK",
          amount: "9007199254740993",
          mint: "MOCK_USD",
          recipient: "mock-merchant",
          expiry: new Date(Date.now() + 3600000).toISOString(),
        },
      });
      assert.equal(response.statusCode, 200);
      methods.length = 0;
      const { port } = new URL(
        await app.listen({ host: "127.0.0.1", port: 0 }),
      );
      const options = {
        cwd,
        timeout: 20000,
        env: {
          PATH: process.env.PATH,
          HOME: cwd,
          SOLVAHANA_PORT: port,
          SOLVAHANA_AUDITOR_KEY: keys.auditor,
          npm_config_offline: "true",
          npm_config_cache: join(cwd, "cache"),
          npm_config_ignore_scripts: "true",
        },
      };
      await promisify(execFile)(
        process.execPath,
        [
          "--input-type=module",
          "-e",
          `
      import assert from "node:assert/strict";
      import { createReports, createAgent, SolVahanaError } from "@solvahana/reports";
      assert.equal(typeof createAgent, "function");
      assert.ok(SolVahanaError.prototype instanceof Error);
      const reports = createReports({key: process.env.SOLVAHANA_AUDITOR_KEY, port: Number(process.env.SOLVAHANA_PORT)});
      const {orders} = await reports.orders({ reference:"SDK-PACK" });
      assert.equal(orders.length, 1);
      assert.equal(orders[0].amount, "9007199254740993");
      assert.equal(orders[0].recipient, undefined);
      assert.equal((await reports.orders({reference:"ABSENT"})).orders.length, 0);
    `,
        ],
        options,
      );
      async function callTools(calls, agentKey) {
        const args = ["run", "--silent", "mcp"];
        const env = { ...options.env };
        if (agentKey) {
          args.push("--", "--agent");
          delete env.SOLVAHANA_AUDITOR_KEY;
          env.SOLVAHANA_AGENT_KEY = agentKey;
        }
        const payload = calls
          .map(
            ([name, params], i) =>
              JSON.stringify({
                jsonrpc: "2.0",
                id: i + 3,
                method: "tools/call",
                params: { name, arguments: params },
              }) + "\n",
          )
          .join("");
        const output = await new Promise((resolve, reject) => {
          const cli = process.env.npm_execpath;
          const child = execFile(
            cli ? process.execPath : "npm",
            cli ? [cli, ...args] : args,
            { ...options, env },
            (error, stdout) => (error ? reject(error) : resolve(stdout)),
          );
          child.stdin.on("error", reject);
          child.stdin.end(input + payload);
        });
        const replies = output
          .trim()
          .split("\n")
          .map((line) => JSON.parse(line));
        return calls.map((_, i) => replies.find((msg) => msg.id === i + 3));
      }
      const [reply] = await callTools([["orders", { reference: "SDK-PACK" }]]);
      assert.equal(reply.id, 3);
      assert.equal(
        reply.result.structuredContent.orders[0].amount,
        "9007199254740993",
      );
      assert.ok(
        methods.length >= 3 && methods.every((method) => method === "GET"),
      );

      await t.test(
        "a JavaScript proposal replayed over MCP consumes one draft and cannot self-approve",
        async () => {
          const access = await app.inject({
            url: "/v1/access",
            headers: { authorization: "Bearer " + keys.operator },
          });
          const { tenant } = access.json();
          const agent = await db.tx((q) => issueCredential(q, tenant, "agent"));
          const proposal = {
            reference: "PACK-REPLAY",
            amount: "7",
            expiry: new Date(Date.now() + 600000).toISOString(),
            idempotencyKey: randomUUID(),
          };
          const { SOLVAHANA_AUDITOR_KEY, ...env } = options.env;
          const { stdout } = await promisify(execFile)(
            process.execPath,
            [
              "--input-type=module",
              "-e",
              `
          import { createAgent } from "@solvahana/reports";
          const agent=createAgent({key:process.env.SOLVAHANA_AGENT_KEY,port:Number(process.env.SOLVAHANA_PORT)});
          const before=await agent.budget();
          const {id}=await agent.propose(JSON.parse(process.env.PROPOSAL));
          console.log(JSON.stringify({id,remaining:before.remaining}));
        `,
            ],
            {
              ...options,
              env: {
                ...env,
                SOLVAHANA_AGENT_KEY: agent.key,
                PROPOSAL: JSON.stringify(proposal),
              },
            },
          );
          const { id, remaining } = JSON.parse(stdout);
          const [retry, conflict, outcome, approve, budget, status] =
            await callTools(
              [
                ["propose", proposal],
                ["propose", { ...proposal, amount: "8" }],
                ["outcome", { idempotencyKey: proposal.idempotencyKey }],
                ["approve", { id }],
                ["budget", {}],
                ["status", { id }],
              ],
              agent.key,
            );
          assert.deepEqual(retry.result.structuredContent, { id });
          assert.equal(
            JSON.parse(conflict.result.content[0].text).code,
            "key_conflict",
          );
          assert.deepEqual(outcome.result.structuredContent, {
            state: "Committed",
            id,
          });
          assert.equal(approve.error.code, -32602);
          assert.equal(
            BigInt(budget.result.structuredContent.remaining),
            BigInt(remaining) - 7n,
          );
          assert.equal(status.result.structuredContent.state, "Draft");
          const page = await app.inject({
            url: "/v1/reports/orders?reference=PACK-REPLAY",
            headers: { authorization: "Bearer " + keys.auditor },
          });
          assert.deepEqual(
            page.json().orders.map((row) => row.id),
            [id],
          );
        },
      );
    },
  );
});

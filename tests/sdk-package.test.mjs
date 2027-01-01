import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

test("release archive installs offline and exposes the SDK and both MCP modes", (t) => {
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
  execFileSync(
    process.execPath,
    [
      "--input-type=module",
      "-e",
      `
    import assert from "node:assert/strict";
    import { createReports, createAgent, SolVahanaError } from "@solvahana/reports";
    assert.equal(typeof createReports({key:"fixture"}).orders, "function");
    assert.equal(typeof createAgent, "function");
    assert.ok(SolVahanaError.prototype instanceof Error);
  `,
    ],
    { cwd, timeout: 10000 },
  );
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
});

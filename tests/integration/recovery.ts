import { restoredState } from "../../services/api/restore-review.js";
import test from "node:test";
import assert from "node:assert/strict";
import { randomBytes, randomUUID } from "node:crypto";
import {
  mkdtemp,
  mkdir,
  readFile,
  readdir,
  symlink,
  writeFile,
  rm,
  stat,
} from "node:fs/promises";
import { join, resolve } from "node:path";
import { tmpdir } from "node:os";
import { spawnSync } from "node:child_process";
import { secret, hash } from "../../packages/core/index.js";
import { database, migrate, provision } from "../../services/api/database.js";
import { recovery } from "../../services/api/recovery.js";
import {
  lockLocal,
  requireReleased,
} from "../../services/api/local-storage.js";
import { simulate } from "../../services/worker/index.js";

test("encrypted recovery holds pending work until reconciliation and rejects changed records", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "sv-restore-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const source = join(root, "source"),
    target = join(root, ".local"),
    backup = join(root, "sandbox.svb");
  const key = randomBytes(32).toString("hex"),
    checkout = secret();
  await mkdir(source);
  await writeFile(join(source, "link"), checkout);
  await writeFile(join(source, "keys.json"), "do not archive");
  const db = await database(undefined, join(source, "pg"));
  const order = randomUUID();
  try {
    await migrate(db);
    const keys = await provision(db, "Recovery");
    await db.tx(async (q) => {
      const { id, tenant } = (
        await q("SELECT id,tenant FROM credentials WHERE verifier=$1", [
          hash(keys.operator!),
        ])
      )[0]!;
      await q(
        "INSERT INTO orders(id,tenant,creator,kind,reference,mint,amount,recipient,description,expiry,state) VALUES($1,$2,$3,'invoice','RESTORED','MOCK_USD',100,'mock-merchant','',now()+interval '1 day','Processing')",
        [order, tenant, id],
      );
      await q("INSERT INTO payments(id,tenant,source) VALUES($1,$2,$3)", [
        randomUUID(),
        tenant,
        order,
      ]);
    });
  } finally {
    await db.close();
  }
  const unlock = await lockLocal(source);
  await assert.rejects(recovery(source, ["save", backup], key), /locked/);
  unlock();
  await recovery(source, ["save", backup], key);
  assert.equal((await stat(backup)).mode & 0o777, 0o600);
  await assert.rejects(recovery(source, ["save", backup], key), {
    code: "EEXIST",
  });
  const original = await readFile(backup);
  const bytes = Buffer.from(original);
  assert.equal(bytes.includes(checkout), false);
  await assert.rejects(recovery(target, ["restore", backup], "0".repeat(64)));
  bytes[24] = bytes[24]! ^ 1;
  await writeFile(backup + ".bad", bytes);
  await assert.rejects(recovery(target, ["restore", backup + ".bad"], key));
  await assert.rejects(stat(target), { code: "ENOENT" });
  const cliRoot = join(root, "cli");
  await mkdir(cliRoot);
  await symlink(resolve("db"), join(cliRoot, "db"), "dir");
  await symlink(source, join(cliRoot, ".local"), "dir");
  const scratch = join(root, "scratch");
  await mkdir(scratch);
  async function verify(path: string, expected: number, credential = key) {
    const result = spawnSync(
      process.execPath,
      [resolve("build/services/api/recovery-command.js"), "verify", path],
      {
        cwd: cliRoot,
        encoding: "utf8",
        timeout: 30000,
        env: {
          PATH: process.env.PATH,
          TMPDIR: scratch,
          NODE_DISABLE_COMPILE_CACHE: "1",
          SOLVAHANA_NETWORK: "mock",
          SOLVAHANA_BACKUP_KEY: credential,
        },
      },
    );
    assert.equal(result.status, expected, result.stderr);
    assert.deepEqual(
      (await readdir(scratch)).filter((name) =>
        name.startsWith("solvahana-verify-"),
      ),
      [],
    );
    for (const privateValue of [credential, checkout, order, "RESTORED", path])
      assert.ok(!(result.stdout + result.stderr).includes(privateValue));
    if (expected === 1) {
      assert.equal(result.stdout, "");
      return;
    }
    return JSON.parse(result.stdout);
  }
  const busy = await lockLocal(source);
  try {
    const summary = await verify(backup, 0);
    assert.deepEqual(summary, {
      verified: true,
      schemaVersion: 7,
      workspaceCount: 1,
      processing: "1",
      reviewRequired: "0",
      blocked: false,
    });
    await assert.rejects(lockLocal(source), /locked/);
    await verify(backup + ".bad", 1);
    await verify(backup, 1, "0".repeat(64));
    await assert.rejects(recovery(source, ["verify", backup, "extra"], key));
  } finally {
    busy();
  }
  assert.deepEqual(await readFile(backup), original);
  const report = await recovery(target, ["restore", backup], key);
  assert.ok("review" in report && report.review);
  assert.equal(report.workspaces[0]?.unresolved[0]?.id, order);
  assert.equal(await readFile(join(target, "link"), "utf8"), checkout);
  await assert.rejects(stat(join(target, "keys.json")), { code: "ENOENT" });
  await assert.rejects(recovery(target, ["restore", backup], key), {
    code: "EEXIST",
  });
  const start = spawnSync(
    process.execPath,
    [resolve("build/services/api/main.js")],
    {
      cwd: root,
      env: { SOLVAHANA_NETWORK: "mock" },
      timeout: 5000,
      encoding: "utf8",
    },
  );
  assert.equal(start.status, 1);
  assert.match(start.stderr, /Restore held/);
  await assert.rejects(recovery(target, ["release", "wrong"]));
  const broken = join(root, "broken");
  const other = await recovery(broken, ["restore", backup], key);
  assert.ok("review" in other && other.review);
  await assert.rejects(recovery(target, ["release", other.review]));
  const restored = await database(undefined, join(broken, "pg"));
  try {
    await restored.tx((q) =>
      q("UPDATE orders SET state='Simulated' WHERE id=$1", [order]),
    );
  } finally {
    await restored.close();
  }
  const blocked = await recovery(broken, ["inspect"]);
  assert.ok("review" in blocked && blocked.blocked && blocked.review === null);
  await assert.rejects(recovery(broken, ["release", other.review]));
  await assert.rejects(requireReleased(broken));
  // A payment-only review would miss each of these changes.
  const initial = report.workspaces[0]!;
  assert.equal(initial.controls.credentials.length, 3);
  assert.ok(initial.controls.credentials.every((c) => !("verifier" in c)));
  assert.equal(JSON.stringify(report).includes(checkout), false);
  const tenant = initial.tenant;
  const replaceState = async (sql: string) => {
    const held = await database(undefined, join(target, "pg"));
    try {
      await held.tx((q) => q(sql, [tenant]));
    } finally {
      await held.close();
    }
  };
  async function recheck(stale: string) {
    await assert.rejects(
      recovery(target, ["release", stale]),
      /Review mismatch/,
    );
    await assert.rejects(requireReleased(target));
    const current = await recovery(target, ["inspect"]);
    assert.ok("review" in current && current.review);
    assert.notEqual(current.review, stale);
    assert.deepEqual(current.workspaces[0]!.totals, initial.totals);
    assert.deepEqual(current.workspaces[0]!.unresolved, initial.unresolved);
    return { code: current.review, controls: current.workspaces[0]!.controls };
  }
  await replaceState(
    "UPDATE credentials SET verifier='changed-'||id::text WHERE tenant=$1",
  );
  const changedKey = await recheck(report.review);
  assert.deepEqual(changedKey.controls, initial.controls);
  await writeFile(join(target, "link"), secret());
  const changedLink = await recheck(changedKey.code);
  await replaceState(
    "UPDATE organizations SET frozen=true,single_limit=20 WHERE id=$1",
  );
  const frozen = await recheck(changedLink.code);
  assert.equal(frozen.controls.frozen, true);
  assert.equal(frozen.controls.singleLimit, "20");
  await replaceState(
    "INSERT INTO agent_policies(tenant,version,single_cap,daily_cap,request_cap) VALUES($1,1,10,20,0)",
  );
  const paused = await recheck(frozen.code);
  assert.equal(paused.controls.policyVersion, 1);
  assert.equal(paused.controls.agentRequestLimit, 0);
  await recovery(target, ["release", paused.code]);
  await requireReleased(target);
  const resumed = await database(undefined, join(target, "pg"));
  try {
    assert.equal(await simulate(resumed), 1);
    assert.equal(await simulate(resumed), 0);
    assert.equal(
      (
        await resumed.tx((q) =>
          q("SELECT id FROM audit WHERE event='restore.reconciled'"),
        )
      ).length,
      1,
    );
  } finally {
    await resumed.close();
  }
  const inconsistent = await database(undefined, join(source, "pg"));
  try {
    await inconsistent.tx((q) =>
      q("UPDATE orders SET state='Simulated' WHERE id=$1", [order]),
    );
  } finally {
    await inconsistent.close();
  }
  const mismatch = join(root, "mismatch.svb");
  await recovery(source, ["save", mismatch], key);
  const blockedCheck = await verify(mismatch, 2);
  assert.equal(blockedCheck.blocked, true);
  assert.equal(blockedCheck.reviewRequired, "1");
  assert.equal(blockedCheck.verified, false);
});

test("restore review includes audit records beyond the first cursor batch", async (t) => {
  const db = await database();
  t.after(() => db.close());
  await migrate(db);
  await db.tx(async (q) => {
    const tenant = randomUUID();
    await q("INSERT INTO organizations(id,name) VALUES($1,'Review')", [tenant]);
    await q(
      "INSERT INTO audit(tenant,subject,event) SELECT $1,$1,'batch.test' FROM generate_series(1,250)",
      [tenant],
    );
    const checkout = secret();
    const first = await restoredState(q, checkout);
    assert.equal(await restoredState(q, checkout), first);
    await q(
      "INSERT INTO audit(tenant,subject,event) VALUES($1,$1,'tail.test')",
      [tenant],
    );
    assert.notEqual(await restoredState(q, checkout), first);
  });
});

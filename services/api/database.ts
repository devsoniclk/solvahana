import { issueCredential } from "./credentials.js";
import { Pool } from "pg";
import { readFile } from "node:fs/promises";
import { randomUUID } from "node:crypto";
import { hash } from "../../packages/core/index.js";
export type Query = (
  sql: string,
  params?: unknown[],
) => Promise<Record<string, any>[]>;
export interface Database {
  tx<T>(fn: (q: Query) => Promise<T>): Promise<T>;
  close(): Promise<void>;
}
export async function database(url?: string, path?: string): Promise<Database> {
  if (!url) {
    const { PGlite } = await import("@electric-sql/pglite");
    const db = new PGlite(path);
    return {
      tx: (fn) =>
        db.transaction((t) =>
          fn(
            async (sql, p) => (await t.query<Record<string, any>>(sql, p)).rows,
          ),
        ),
      close: () => db.close(),
    };
  }
  const pool = new Pool({
    connectionString: url,
    max: 12,
    connectionTimeoutMillis: 5000,
    statement_timeout: 8000,
  });
  pool.on("error", () => console.error("Database connection lost"));
  return {
    async tx(fn) {
      const c = await pool.connect();
      try {
        await c.query("BEGIN");
        const result = await fn(async (sql, p) => (await c.query(sql, p)).rows);
        await c.query("COMMIT");
        return result;
      } catch (e) {
        await c.query("ROLLBACK");
        throw e;
      } finally {
        c.release();
      }
    },
    close: () => pool.end(),
  };
}
export async function migrate(db: Database) {
  const migrations = await Promise.all(
    ["001", "002", "003", "004", "005", "006", "007"].map((name) =>
      readFile("db/migrations/" + name + ".sql", "utf8"),
    ),
  );
  await db.tx(async (q) => {
    await q(
      "CREATE TABLE IF NOT EXISTS migrations(version int primary key, checksum text NOT NULL)",
    );
    await q("LOCK TABLE migrations IN EXCLUSIVE MODE");
    const applied = await q(
      "SELECT version,checksum FROM migrations ORDER BY version",
    );
    for (const [index, row] of applied.entries()) {
      if (
        row.version !== index + 1 ||
        !migrations[index] ||
        row.checksum !== hash(migrations[index]!)
      )
        throw Error("Migration checksum or sequence mismatch");
    }
    for (const [index, sql] of migrations.entries()) {
      if (index < applied.length) continue;
      // Statement boundaries precede unindented SQL, never a PL/pgSQL body.
      for (const statement of sql
        .split(/;\s*\n(?=CREATE |ALTER |UPDATE |INSERT |-- |$)/)
        .filter((x) => x.trim()))
        await q(statement);
      await q("INSERT INTO migrations VALUES ($1,$2)", [index + 1, hash(sql)]);
    }
  });
}
export async function provision(db: Database, name: string) {
  const tenant = randomUUID();
  return db.tx(async (q) => {
    await q("INSERT INTO organizations(id,name) VALUES($1,$2)", [tenant, name]);
    const keys: Record<string, string> = {};
    for (const role of ["operator", "approver", "auditor"] as const) {
      keys[role] = (await issueCredential(q, tenant, role)).key;
    }
    return keys;
  });
}

import { cpSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import { drizzle } from "drizzle-orm/node-postgres";
import { migrate } from "drizzle-orm/node-postgres/migrator";
import pg from "pg";

/**
 * A database migrated by v0.69.1 has to reach the current schema with its API keys intact.
 *
 * Migration 0016 was edited in place when the product was renamed: v0.69.1 created the keys table
 * as `loopscale_api_keys`, the current file creates `looptrace_api_keys`, and 0034 alters the new
 * name. Started from v0.69.1, 0034 failed with "relation does not exist", the migrator rolled back
 * and the server never booted (#40).
 *
 * The test rebuilds that state from the current migrations: it applies them up to 0033 and gives
 * the keys table back the v0.69.1 names. The rename was the only difference in 0016 between the
 * tag and today.
 */

const PG_URI = process.env["LOOPTRACE_PG_URI"];
const MIGRATIONS = fileURLToPath(new URL("./migrations", import.meta.url));
const FIRST_MIGRATION_AFTER_THE_TAG = "0034_api_key_prefix_width";
const suite = PG_URI ? describe : describe.skip;

const cleanups: Array<() => Promise<void>> = [];

afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

async function admin<T>(fn: (client: pg.Client) => Promise<T>): Promise<T> {
  const client = new pg.Client({ connectionString: PG_URI as string });
  await client.connect();
  try {
    return await fn(client);
  } finally {
    await client.end();
  }
}

async function isolatedDatabase(): Promise<pg.Pool> {
  const name = `api_keys_upgrade_${Date.now().toString(36)}`;
  await admin((c) => c.query(`CREATE DATABASE "${name}"`));
  const url = new URL(PG_URI as string);
  url.pathname = `/${name}`;
  const pool = new pg.Pool({ connectionString: url.toString() });
  cleanups.push(async () => {
    await pool.end();
    await admin((c) => c.query(`DROP DATABASE IF EXISTS "${name}" WITH (FORCE)`));
  });
  return pool;
}

/** A copy of the migrations whose journal stops before the first migration the tag did not ship. */
function migrationsAsOfTheTag(): string {
  const dir = mkdtempSync(join(tmpdir(), "looptrace-migrations-"));
  cleanups.push(async () => rmSync(dir, { recursive: true, force: true }));
  cpSync(MIGRATIONS, dir, { recursive: true });
  const journalPath = join(dir, "meta", "_journal.json");
  const journal = JSON.parse(readFileSync(journalPath, "utf8")) as { entries: Array<{ tag: string }> };
  const at = journal.entries.findIndex((e) => e.tag === FIRST_MIGRATION_AFTER_THE_TAG);
  if (at === -1) throw new Error(`${FIRST_MIGRATION_AFTER_THE_TAG} is not in the migrations journal`);
  journal.entries = journal.entries.slice(0, at);
  writeFileSync(journalPath, JSON.stringify(journal));
  return dir;
}

suite("migration: a database from v0.69.1 keeps its API keys", () => {
  async function databaseAsTheTagLeftIt(): Promise<pg.Pool> {
    const pool = await isolatedDatabase();
    await migrate(drizzle(pool), { migrationsFolder: migrationsAsOfTheTag() });
    await pool.query(`
      ALTER TABLE looptrace_api_keys RENAME TO loopscale_api_keys;
      ALTER INDEX looptrace_api_keys_pkey RENAME TO loopscale_api_keys_pkey;
      ALTER INDEX looptrace_api_keys_key_hash_uq RENAME TO loopscale_api_keys_key_hash_uq;
      ALTER INDEX looptrace_api_keys_subject_tenant_idx RENAME TO loopscale_api_keys_subject_tenant_idx;
      ALTER INDEX looptrace_api_keys_workspace_id_idx RENAME TO loopscale_api_keys_workspace_id_idx;
      INSERT INTO loopscale_api_keys (id, subject, workspace_id, key_name, key_hash, key_prefix, scopes)
      VALUES ('key-from-0-69-1', 'svc', 'ws-a', 'ingest', repeat('a', 64), 'looptrace_li', '["trace:write"]');
    `);
    return pool;
  }

  it("migrates to the current schema and keeps the key", async () => {
    const pool = await databaseAsTheTagLeftIt();

    await migrate(drizzle(pool), { migrationsFolder: MIGRATIONS });

    const keys = await pool.query("SELECT id, workspace_id, key_prefix FROM looptrace_api_keys");
    expect(keys.rows).toEqual([{ id: "key-from-0-69-1", workspace_id: "ws-a", key_prefix: "looptrace_li" }]);
    const legacy = await pool.query("SELECT to_regclass('loopscale_api_keys') AS legacy");
    expect(legacy.rows[0].legacy).toBeNull();
  });

  it("gives the indexes the current names", async () => {
    const pool = await databaseAsTheTagLeftIt();

    await migrate(drizzle(pool), { migrationsFolder: MIGRATIONS });

    const indexes = await pool.query(
      "SELECT indexname FROM pg_indexes WHERE tablename = 'looptrace_api_keys' ORDER BY indexname",
    );
    expect(indexes.rows.map((r: { indexname: string }) => r.indexname)).toEqual([
      "looptrace_api_keys_key_hash_uq",
      "looptrace_api_keys_pkey",
      "looptrace_api_keys_subject_tenant_idx",
      "looptrace_api_keys_workspace_id_idx",
    ]);
  });

  it("leaves a database that already has the current names alone", async () => {
    const pool = await isolatedDatabase();

    await migrate(drizzle(pool), { migrationsFolder: MIGRATIONS });

    const legacy = await pool.query("SELECT to_regclass('loopscale_api_keys') AS legacy");
    expect(legacy.rows[0].legacy).toBeNull();
  });
});

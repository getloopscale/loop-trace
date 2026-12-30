import { cpSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import { drizzle } from "drizzle-orm/node-postgres";
import { migrate } from "drizzle-orm/node-postgres/migrator";
import pg from "pg";

/**
 * A trace stored before #111 has bounds over every span, so an evaluation span sent days later
 * is its end. Migrating must give it the bounds of its root spans, the rule ingest applies now,
 * and leave a trace with no root span as it was.
 */

const PG_URI = process.env["LOOPTRACE_PG_URI"];
const MIGRATIONS = fileURLToPath(new URL("./migrations", import.meta.url));
const BOUNDS_MIGRATION = "0048_trace_bounds_from_root_spans";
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
  const name = `trace_bounds_${Date.now().toString(36)}`;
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

/** A copy of the migrations whose journal stops before the bounds migration. */
function migrationsBeforeTheBounds(): string {
  const dir = mkdtempSync(join(tmpdir(), "looptrace-migrations-"));
  cleanups.push(async () => rmSync(dir, { recursive: true, force: true }));
  cpSync(MIGRATIONS, dir, { recursive: true });
  const journalPath = join(dir, "meta", "_journal.json");
  const journal = JSON.parse(readFileSync(journalPath, "utf8")) as { entries: Array<{ tag: string }> };
  const at = journal.entries.findIndex((e) => e.tag === BOUNDS_MIGRATION);
  if (at === -1) throw new Error(`${BOUNDS_MIGRATION} is not in the migrations journal`);
  journal.entries = journal.entries.slice(0, at);
  writeFileSync(journalPath, JSON.stringify(journal));
  return dir;
}

suite("migration: trace bounds come from the root spans", () => {
  it("recomputes a stretched trace and leaves a rootless one alone", async () => {
    const pool = await isolatedDatabase();
    await migrate(drizzle(pool), { migrationsFolder: migrationsBeforeTheBounds() });
    await pool.query(`
      INSERT INTO spans (span_id, trace_id, parent_span_id, name, start_time_unix_nano, end_time_unix_nano, ingested_at) VALUES
        ('root', 't-evaluated', NULL, 'builder pass', '1700000000000000000', '1700000194000000000', now()),
        ('verdict', 't-evaluated', 'root', 'efficiency', '1700500000000000000', '1700500000000000000', now()),
        ('orphan', 't-rootless', 'gone', 'step', '1700000001000000000', '1700000009000000000', now());
      INSERT INTO traces (trace_id, name, start_time_unix_nano, end_time_unix_nano, updated_at) VALUES
        ('t-evaluated', 'builder pass', '1700000000000000000', '1700500000000000000', now()),
        ('t-rootless', 'step', '1700000001000000000', '1700000009000000000', now());
    `);

    await migrate(drizzle(pool), { migrationsFolder: MIGRATIONS });

    const { rows } = await pool.query<{ trace_id: string; start_time_unix_nano: string; end_time_unix_nano: string }>(
      "SELECT trace_id, start_time_unix_nano, end_time_unix_nano FROM traces ORDER BY trace_id",
    );
    expect(rows).toEqual([
      { trace_id: "t-evaluated", start_time_unix_nano: "1700000000000000000", end_time_unix_nano: "1700000194000000000" },
      { trace_id: "t-rootless", start_time_unix_nano: "1700000001000000000", end_time_unix_nano: "1700000009000000000" },
    ]);
  });
});

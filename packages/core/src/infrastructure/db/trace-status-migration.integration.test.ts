import { cpSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import { drizzle } from "drizzle-orm/node-postgres";
import { migrate } from "drizzle-orm/node-postgres/migrator";
import pg from "pg";

/**
 * A trace stored before #126 is `error` when any of its spans errored, so an agent that recovered
 * from a failed tool call reads as a failed run. Migrating must give it the status of its root
 * spans, the rule ingest applies now, keep a trace with no root span on the old rule, and count
 * the errored spans of every trace.
 */

const PG_URI = process.env["LOOPTRACE_PG_URI"];
const MIGRATIONS = fileURLToPath(new URL("./migrations", import.meta.url));
const STATUS_MIGRATION = "0050_trace_status_from_root_spans";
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
  const name = `trace_status_${Date.now().toString(36)}`;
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

/** A copy of the migrations whose journal stops before the status migration. */
function migrationsBeforeTheStatus(): string {
  const dir = mkdtempSync(join(tmpdir(), "looptrace-migrations-"));
  cleanups.push(async () => rmSync(dir, { recursive: true, force: true }));
  cpSync(MIGRATIONS, dir, { recursive: true });
  const journalPath = join(dir, "meta", "_journal.json");
  const journal = JSON.parse(readFileSync(journalPath, "utf8")) as { entries: Array<{ tag: string }> };
  const at = journal.entries.findIndex((e) => e.tag === STATUS_MIGRATION);
  if (at === -1) throw new Error(`${STATUS_MIGRATION} is not in the migrations journal`);
  journal.entries = journal.entries.slice(0, at);
  writeFileSync(journalPath, JSON.stringify(journal));
  return dir;
}

suite("migration: trace status comes from the root spans", () => {
  it("recomputes the status of a trace with a root span and counts every trace's errored spans", async () => {
    const pool = await isolatedDatabase();
    await migrate(drizzle(pool), { migrationsFolder: migrationsBeforeTheStatus() });
    await pool.query(`
      INSERT INTO spans (span_id, trace_id, parent_span_id, name, start_time_unix_nano, end_time_unix_nano, status_code, ingested_at) VALUES
        ('root', 't-recovered', NULL, 'builder pass', '1700000000000000000', '1700000194000000000', '1', now()),
        ('step', 't-recovered', 'root', 'shell step', '1700000001000000000', '1700000002000000000', '2', now()),
        ('fail-root', 't-failed', NULL, 'builder pass', '1700000000000000000', '1700000001000000000', 'STATUS_CODE_ERROR', now()),
        ('orphan', 't-rootless', 'gone', 'step', '1700000001000000000', '1700000009000000000', 'ERROR', now()),
        ('fine', 't-clean', NULL, 'builder pass', '1700000000000000000', '1700000001000000000', NULL, now());
      INSERT INTO traces (trace_id, name, status_code, updated_at) VALUES
        ('t-recovered', 'builder pass', 'error', now()),
        ('t-failed', 'builder pass', 'error', now()),
        ('t-rootless', 'step', 'error', now()),
        ('t-clean', 'builder pass', 'ok', now());
    `);

    await migrate(drizzle(pool), { migrationsFolder: MIGRATIONS });

    const { rows } = await pool.query<{ trace_id: string; status_code: string; error_span_count: number }>(
      "SELECT trace_id, status_code, error_span_count FROM traces ORDER BY trace_id",
    );
    expect(rows).toEqual([
      { trace_id: "t-clean", status_code: "ok", error_span_count: 0 },
      { trace_id: "t-failed", status_code: "error", error_span_count: 1 },
      { trace_id: "t-recovered", status_code: "ok", error_span_count: 1 },
      { trace_id: "t-rootless", status_code: "error", error_span_count: 1 },
    ]);
  });
});

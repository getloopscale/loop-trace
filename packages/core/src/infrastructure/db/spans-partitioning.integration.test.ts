import { cpSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import { drizzle } from "drizzle-orm/node-postgres";
import { migrate } from "drizzle-orm/node-postgres/migrator";
import pg from "pg";

import type { Span } from "../../domain/observability/span.js";
import { createPool, DrizzleSpanRepository } from "./observability/drizzle-span-repository.js";
import { RetentionRowSecurityError } from "./retention-repository.js";
import {
  ensureSpanPartitions,
  LIST_SPAN_PARTITIONS_SQL,
  SpanPartitionError,
  toSpanPartitions,
} from "./span-partitions.js";

/**
 * `spans` partitioned by ingestion time (migration 0035): the conversion of a table with
 * rows, the partitions the server creates, the deduplication the primary key no longer
 * gives, and retention by whole partition.
 *
 * Every test builds its own database on the server LOOPTRACE_PG_URI points at. These tests
 * create and drop partitions, and the other files of this suite share one database.
 */
const PG_URI = process.env["LOOPTRACE_PG_URI"];
const MIGRATIONS = fileURLToPath(new URL("./migrations", import.meta.url));
const PARTITIONING_MIGRATION = "0035_spans_partitioned_by_ingestion_time";
const suite = PG_URI ? describe : describe.skip;

const DAY_MS = 86_400_000;

interface IsolatedDatabase {
  uri: string;
  pool: pg.Pool;
}

const cleanups: Array<() => Promise<void>> = [];

async function admin<T>(fn: (client: pg.Client) => Promise<T>): Promise<T> {
  const client = new pg.Client({ connectionString: PG_URI as string });
  await client.connect();
  try {
    return await fn(client);
  } finally {
    await client.end();
  }
}

/** The password of the throwaway owner roles; they exist only inside one test. */
const OWNER_ROLE_PASSWORD = "spans_partitioning_owner";

/** A database of its own, dropped after the test. `owner` connects as that role. */
async function isolatedDatabase(label: string, owner?: string): Promise<IsolatedDatabase> {
  const name = `spans_partitioning_${label}_${Date.now().toString(36)}`;
  await admin(async (c) => {
    if (owner) {
      await c.query(`DROP ROLE IF EXISTS "${owner}"`);
      // A password, so the role can log in where the server asks for one and not only
      // under trust authentication.
      await c.query(`CREATE ROLE "${owner}" LOGIN PASSWORD '${OWNER_ROLE_PASSWORD}'`);
    }
    await c.query(`CREATE DATABASE "${name}"${owner ? ` OWNER "${owner}"` : ""}`);
  });
  const url = new URL(PG_URI as string);
  url.pathname = `/${name}`;
  if (owner) {
    url.username = owner;
    url.password = OWNER_ROLE_PASSWORD;
  }
  const pool = createPool(url.toString());
  cleanups.push(async () => {
    await pool.end();
    await admin(async (c) => {
      await c.query(`DROP DATABASE IF EXISTS "${name}" WITH (FORCE)`);
      if (owner) await c.query(`DROP ROLE IF EXISTS "${owner}"`);
    });
  });
  return { uri: url.toString(), pool };
}

/** Runs `fn` in `db` as the superuser of LOOPTRACE_PG_URI, whom row security does not bind. */
async function asSuperuser<T>(db: IsolatedDatabase, fn: (client: pg.Client) => Promise<T>): Promise<T> {
  const url = new URL(PG_URI as string);
  url.pathname = new URL(db.uri).pathname;
  const client = new pg.Client({ connectionString: url.toString() });
  await client.connect();
  try {
    return await fn(client);
  } finally {
    await client.end();
  }
}

/** The migrations up to, and not including, the one that partitions `spans`. */
function migrationsBeforePartitioning(): string {
  const dir = mkdtempSync(join(tmpdir(), "looptrace-migrations-"));
  cpSync(MIGRATIONS, dir, { recursive: true });
  const journalPath = join(dir, "meta", "_journal.json");
  const journal = JSON.parse(readFileSync(journalPath, "utf8")) as { entries: Array<{ tag: string }> };
  const at = journal.entries.findIndex((e) => e.tag === PARTITIONING_MIGRATION);
  if (at === -1) throw new Error(`${PARTITIONING_MIGRATION} is not in the migrations journal`);
  journal.entries = journal.entries.slice(0, at);
  writeFileSync(journalPath, JSON.stringify(journal));
  cleanups.push(async () => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function span(overrides: Partial<Span> & Pick<Span, "spanId" | "traceId">): Span {
  return {
    name: "op",
    startTimeUnixNano: "1700000000000000000",
    endTimeUnixNano: "1700000000100000000",
    ...overrides,
  };
}

async function partitionOf(pool: pg.Pool, spanId: string): Promise<string[]> {
  const res = await pool.query(
    "SELECT tableoid::regclass::text AS partition FROM spans WHERE span_id = $1 ORDER BY 1",
    [spanId],
  );
  return res.rows.map((r) => r.partition as string);
}

async function partitionNames(pool: pg.Pool): Promise<string[]> {
  const res = await pool.query(
    `SELECT c.relname::text AS name FROM pg_inherits i JOIN pg_class c ON c.oid = i.inhrelid
     WHERE i.inhparent = 'public.spans'::regclass ORDER BY 1`,
  );
  return res.rows.map((r) => r.name as string);
}

/** The bounds of one partition as instants, whatever time zone the server prints them in. */
async function boundsOf(pool: pg.Pool, name: string): Promise<{ from: Date | null; to: Date | null }> {
  const all = toSpanPartitions((await pool.query(LIST_SPAN_PARTITIONS_SQL)).rows);
  const found = all.find((p) => p.name === name);
  if (!found) throw new Error(`spans has no partition named ${name}`);
  return { from: found.from, to: found.to };
}

const utc = (iso: string): Date => new Date(`${iso}T00:00:00.000Z`);

afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

suite("migration: a spans table with rows becomes partitioned", () => {
  async function migratedWithRows(): Promise<IsolatedDatabase> {
    const db = await isolatedDatabase("migration");
    await migrate(drizzle(db.pool), { migrationsFolder: migrationsBeforePartitioning() });
    await db.pool.query(
      `INSERT INTO spans (span_id, workspace_id, trace_id, name, start_time_unix_nano, end_time_unix_nano,
                          input_value, attributes, ingested_at)
       VALUES ('s-old', 'ws-a', 't-1', 'op', '1', '2', 'hello world', '{"k":"v"}', now() - interval '40 days'),
              ('s-new', 'ws-a', 't-1', 'op', '3', '4', NULL, NULL, now()),
              ('s-new', 'ws-b', 't-9', 'prompt.resolve', '5', '6', NULL, '{"prompt.id":"p1"}', now())`,
    );
    return db;
  }

  it("keeps_every_row_and_its_columns", async () => {
    const db = await migratedWithRows();
    const before = await db.pool.query(
      "SELECT span_id, workspace_id, trace_id, name, input_value, attributes, ingested_at, search_tsv::text FROM spans ORDER BY workspace_id, span_id",
    );

    await migrate(drizzle(db.pool), { migrationsFolder: MIGRATIONS });

    const after = await db.pool.query(
      "SELECT span_id, workspace_id, trace_id, name, input_value, attributes, ingested_at, search_tsv::text FROM spans ORDER BY workspace_id, span_id",
    );
    expect(after.rows).toEqual(before.rows);
    expect(after.rows).toHaveLength(3);
  });

  it("partitions_spans_by_range_on_ingested_at", async () => {
    const db = await migratedWithRows();

    await migrate(drizzle(db.pool), { migrationsFolder: MIGRATIONS });

    const res = await db.pool.query(
      `SELECT c.relkind, pg_get_partkeydef(c.oid) AS key FROM pg_class c WHERE c.oid = 'public.spans'::regclass`,
    );
    expect(res.rows[0]).toEqual({ relkind: "p", key: "RANGE (ingested_at)" });
  });

  it("holds_the_existing_rows_in_one_partition_that_ends_at_the_next_utc_midnight", async () => {
    const db = await migratedWithRows();

    await migrate(drizzle(db.pool), { migrationsFolder: MIGRATIONS });

    expect(await partitionNames(db.pool)).toEqual(["spans_default", "spans_legacy"]);
    expect(await partitionOf(db.pool, "s-old")).toEqual(["spans_legacy"]);
    const nextMidnight = (
      await db.pool.query(
        "SELECT (date_trunc('day', now() AT TIME ZONE 'UTC') + interval '1 day') AT TIME ZONE 'UTC' AS at",
      )
    ).rows[0].at as Date;
    expect(await boundsOf(db.pool, "spans_legacy")).toEqual({ from: null, to: nextMidnight });
  });

  it("keeps_every_index_and_builds_none_twice", async () => {
    const db = await migratedWithRows();
    const indexesOf = async (table: string): Promise<string[]> => {
      const res = await db.pool.query(
        `SELECT regexp_replace(pg_get_indexdef(indexrelid), '^CREATE (UNIQUE )?INDEX \\S+ ON (ONLY )?\\S+ ', '') AS shape
         FROM pg_index WHERE indrelid = $1::regclass ORDER BY 1`,
        [table],
      );
      return res.rows.map((r) => r.shape as string);
    };
    const before = await indexesOf("public.spans");

    await migrate(drizzle(db.pool), { migrationsFolder: MIGRATIONS });

    // Same shapes, except the primary key, which gained the partition key.
    const oldKey = "USING btree (workspace_id, span_id)";
    const newKey = "USING btree (workspace_id, span_id, ingested_at)";
    const expected = before.map((shape) => (shape === oldKey ? newKey : shape)).sort();
    expect(before).toContain(oldKey);
    expect(await indexesOf("public.spans")).toEqual(expected);
    expect(await indexesOf("public.spans_legacy")).toEqual(expected);
  });

  it("forces_row_security_on_the_table_and_on_every_partition", async () => {
    const db = await migratedWithRows();

    await migrate(drizzle(db.pool), { migrationsFolder: MIGRATIONS });

    const res = await db.pool.query(
      `SELECT c.relname::text AS name, c.relrowsecurity AS enabled, c.relforcerowsecurity AS forced,
              (SELECT count(*)::int FROM pg_policy p WHERE p.polrelid = c.oid AND p.polname = 'spans_workspace_isolation') AS policies
       FROM pg_class c WHERE c.relname IN ('spans', 'spans_default', 'spans_legacy') ORDER BY 1`,
    );
    expect(res.rows).toEqual([
      { name: "spans", enabled: true, forced: true, policies: 1 },
      { name: "spans_default", enabled: true, forced: true, policies: 1 },
      { name: "spans_legacy", enabled: true, forced: true, policies: 1 },
    ]);
  });

  it("carries_the_privileges_granted_on_the_table", async () => {
    // Registered before the database so it runs after the database is gone: a role
    // cannot be dropped while a grant in some database names it.
    cleanups.push(() => admin(async (c) => void (await c.query("DROP ROLE IF EXISTS spans_reader_probe"))));
    await admin((c) => c.query("DROP ROLE IF EXISTS spans_reader_probe"));
    await admin((c) => c.query("CREATE ROLE spans_reader_probe"));
    const db = await migratedWithRows();
    await db.pool.query("GRANT SELECT, INSERT ON spans TO spans_reader_probe");

    await migrate(drizzle(db.pool), { migrationsFolder: MIGRATIONS });

    const res = await db.pool.query(
      `SELECT privilege_type FROM information_schema.role_table_grants
       WHERE table_name = 'spans' AND grantee = 'spans_reader_probe' ORDER BY 1`,
    );
    expect(res.rows.map((r) => r.privilege_type)).toEqual(["INSERT", "SELECT"]);
  });

  it("drops_the_old_table_instead_of_attaching_it_when_it_has_no_rows", async () => {
    const db = await isolatedDatabase("empty");

    await migrate(drizzle(db.pool), { migrationsFolder: MIGRATIONS });

    expect(await partitionNames(db.pool)).toEqual(["spans_default"]);
    const legacy = await db.pool.query("SELECT to_regclass('public.spans_legacy') AS oid");
    expect(legacy.rows[0].oid).toBeNull();
  });

  it("runs_as_an_owner_who_is_not_a_superuser", async () => {
    // The role staging runs as: it owns the database and bypasses nothing.
    const db = await isolatedDatabase("owner", "spans_owner_probe");
    await migrate(drizzle(db.pool), { migrationsFolder: migrationsBeforePartitioning() });
    const client = await db.pool.connect();
    try {
      await client.query("SELECT set_config('app.workspace_id', 'ws-a', false)");
      await client.query(
        `INSERT INTO spans (span_id, workspace_id, trace_id, name, start_time_unix_nano, end_time_unix_nano)
         VALUES ('s1', 'ws-a', 't1', 'op', '1', '2')`,
      );
    } finally {
      // Destroyed, not pooled: it carries a workspace.
      client.release(true);
    }

    await migrate(drizzle(db.pool), { migrationsFolder: MIGRATIONS });

    // Forced row security hides the row from the owner, so the migration must not take
    // the table for empty and drop it.
    expect(await partitionNames(db.pool)).toEqual(["spans_default", "spans_legacy"]);
    const rows = await asSuperuser(db, async (c) => (await c.query("SELECT count(*)::int AS n FROM spans")).rows[0].n as number);
    expect(rows).toBe(1);
  });
});

suite("ensureSpanPartitions: the server creates the partitions ahead", () => {
  async function migrated(label: string, owner?: string): Promise<IsolatedDatabase> {
    const db = await isolatedDatabase(label, owner);
    await migrate(drizzle(db.pool), { migrationsFolder: MIGRATIONS });
    return db;
  }

  // 2024-01-03 is a Wednesday.
  const NOW = new Date("2024-01-03T10:00:00.000Z");

  it("creates_this_week_and_the_next_when_retention_is_configured", async () => {
    const db = await migrated("weeks");

    const created = await ensureSpanPartitions(db.pool, NOW, "week");

    expect(created).toEqual(["spans_p20240101", "spans_p20240108"]);
    expect(await partitionNames(db.pool)).toEqual(["spans_default", "spans_p20240101", "spans_p20240108"]);
  });

  it("creates_this_month_and_the_next_when_retention_is_not_configured", async () => {
    const db = await migrated("months");

    const created = await ensureSpanPartitions(db.pool, NOW, "month");

    expect(created).toEqual(["spans_p20240101", "spans_p20240201"]);
    expect(await boundsOf(db.pool, "spans_p20240201")).toEqual({ from: utc("2024-02-01"), to: utc("2024-03-01") });
  });

  it("creates_nothing_the_second_time", async () => {
    const db = await migrated("idempotent");
    await ensureSpanPartitions(db.pool, NOW, "week");

    const created = await ensureSpanPartitions(db.pool, NOW, "week");

    expect(created).toEqual([]);
  });

  it("two_servers_at_once_create_each_partition_once", async () => {
    const db = await migrated("concurrent");

    const results = await Promise.all([
      ensureSpanPartitions(db.pool, NOW, "week"),
      ensureSpanPartitions(db.pool, NOW, "week"),
      ensureSpanPartitions(db.pool, NOW, "week"),
    ]);

    expect(results.flat().sort()).toEqual(["spans_p20240101", "spans_p20240108"]);
  });

  it("covers_only_the_time_an_existing_partition_leaves_open", async () => {
    const db = await migrated("gap");
    // A partition that ends on Thursday, as the one holding pre-partitioning rows does.
    await db.pool.query(
      "CREATE TABLE spans_before PARTITION OF spans FOR VALUES FROM (MINVALUE) TO ('2024-01-04 00:00:00+00')",
    );

    const created = await ensureSpanPartitions(db.pool, NOW, "week");

    expect(created).toEqual(["spans_p20240104", "spans_p20240108"]);
    expect(await boundsOf(db.pool, "spans_p20240104")).toEqual({ from: utc("2024-01-04"), to: utc("2024-01-08") });
  });

  it("a_month_partition_already_covers_the_weeks_inside_it", async () => {
    const db = await migrated("mixed");
    await ensureSpanPartitions(db.pool, NOW, "month");

    // Retention is turned on later: January and February are covered, nothing to add.
    const created = await ensureSpanPartitions(db.pool, NOW, "week");

    expect(created).toEqual([]);
  });

  it("moves_the_rows_the_default_partition_held_for_the_new_range", async () => {
    const db = await migrated("move");
    await db.pool.query(
      `INSERT INTO spans (span_id, workspace_id, trace_id, name, start_time_unix_nano, end_time_unix_nano, input_value, ingested_at)
       VALUES ('in-range', 'ws-a', 't1', 'op', '1', '2', 'searchable text', '2024-01-02 12:00:00+00'),
              ('outside',  'ws-a', 't1', 'op', '1', '2', NULL, '2023-06-01 12:00:00+00')`,
    );
    expect(await partitionOf(db.pool, "in-range")).toEqual(["spans_default"]);

    await ensureSpanPartitions(db.pool, NOW, "week");

    expect(await partitionOf(db.pool, "in-range")).toEqual(["spans_p20240101"]);
    expect(await partitionOf(db.pool, "outside")).toEqual(["spans_default"]);
    const moved = await db.pool.query(
      "SELECT input_value, search_tsv::text AS tsv FROM spans WHERE span_id = 'in-range'",
    );
    expect(moved.rows[0]).toEqual({ input_value: "searchable text", tsv: "'searchabl':1 'text':2" });
  });

  it("an_insert_with_no_partition_for_its_time_lands_in_the_default_partition", async () => {
    const db = await migrated("default");

    await db.pool.query(
      `INSERT INTO spans (span_id, workspace_id, trace_id, name, start_time_unix_nano, end_time_unix_nano)
       VALUES ('s1', 'ws-a', 't1', 'op', '1', '2')`,
    );

    expect(await partitionOf(db.pool, "s1")).toEqual(["spans_default"]);
  });

  it("forces_row_security_on_each_partition_it_creates", async () => {
    const db = await migrated("rls");

    await ensureSpanPartitions(db.pool, NOW, "week");

    const res = await db.pool.query(
      `SELECT c.relname::text AS name, c.relrowsecurity AS enabled, c.relforcerowsecurity AS forced,
              (SELECT count(*)::int FROM pg_policy p WHERE p.polrelid = c.oid AND p.polname = 'spans_workspace_isolation') AS policies
       FROM pg_class c WHERE c.relname IN ('spans_default', 'spans_p20240101', 'spans_p20240108') ORDER BY 1`,
    );
    expect(res.rows).toEqual([
      { name: "spans_default", enabled: true, forced: true, policies: 1 },
      { name: "spans_p20240101", enabled: true, forced: true, policies: 1 },
      { name: "spans_p20240108", enabled: true, forced: true, policies: 1 },
    ]);
  });

  it("works_as_an_owner_who_is_not_a_superuser", async () => {
    const db = await migrated("owner_ensure", "spans_owner_probe");

    const created = await ensureSpanPartitions(db.pool, NOW, "week");

    expect(created).toEqual(["spans_p20240101", "spans_p20240108"]);
  });

  it("refuses_a_name_taken_by_a_table_that_is_not_a_partition", async () => {
    const db = await migrated("taken");
    await db.pool.query("CREATE TABLE spans_p20240101 (id int)");

    await expect(ensureSpanPartitions(db.pool, NOW, "week")).rejects.toThrow(SpanPartitionError);
    // Nothing is left half done: the whole run rolled back.
    expect(await partitionNames(db.pool)).toEqual(["spans_default"]);
  });

  /**
   * Creating a partition takes an ACCESS EXCLUSIVE lock on spans_default. Without a lock timeout
   * the request queued behind a long read of that partition, and every ingest and read queued
   * behind the request until the read ended (#41). It gives up instead and the next hourly run
   * tries again, as the retention drop already did.
   */
  it("gives_up_instead_of_queueing_behind_a_long_read_of_the_default_partition", async () => {
    const db = await migrated("busy");
    const reader = await db.pool.connect();
    try {
      await reader.query("BEGIN");
      await reader.query("SELECT count(*) FROM spans_default");

      const started = Date.now();
      await expect(ensureSpanPartitions(db.pool, NOW, "week")).rejects.toMatchObject({ code: "55P03" });
      expect(Date.now() - started).toBeLessThan(15_000);
      expect(await partitionNames(db.pool)).toEqual(["spans_default"]);
    } finally {
      await reader.query("ROLLBACK");
      reader.release();
    }
  }, 30_000);
});

suite("ingest: a span sent again is stored once", () => {
  async function repository(label: string): Promise<{ db: IsolatedDatabase; repo: DrizzleSpanRepository }> {
    const db = await isolatedDatabase(label);
    await migrate(drizzle(db.pool), { migrationsFolder: MIGRATIONS });
    await ensureSpanPartitions(db.pool, new Date(), "week");
    return { db, repo: new DrizzleSpanRepository(drizzle(db.pool)) };
  }

  const count = async (pool: pg.Pool): Promise<number> =>
    (await pool.query("SELECT count(*)::int AS n FROM spans")).rows[0].n as number;

  it("stores_a_resent_span_once", async () => {
    const { db, repo } = await repository("resend");
    await repo.save([span({ spanId: "s1", traceId: "t1" })]);

    await repo.save([span({ spanId: "s1", traceId: "t1" })]);

    expect(await count(db.pool)).toBe(1);
  });

  it("stores_a_resent_span_once_when_the_first_copy_is_in_an_older_partition", async () => {
    const { db, repo } = await repository("older");
    await repo.save([span({ spanId: "s1", traceId: "t1" })]);
    // Three weeks back: another partition (the default one, here) holds the first copy.
    await db.pool.query("UPDATE spans SET ingested_at = now() - interval '21 days' WHERE span_id = 's1'");
    expect(await partitionOf(db.pool, "s1")).toEqual(["spans_default"]);

    await repo.save([span({ spanId: "s1", traceId: "t1" })]);

    expect(await partitionOf(db.pool, "s1")).toEqual(["spans_default"]);
  });

  it("stores_the_new_spans_of_a_batch_that_repeats_an_old_one", async () => {
    const { db, repo } = await repository("mixed");
    await repo.save([span({ spanId: "s1", traceId: "t1" })]);

    await repo.save([span({ spanId: "s1", traceId: "t1" }), span({ spanId: "s2", traceId: "t1" })]);

    const ids = await db.pool.query("SELECT span_id FROM spans ORDER BY 1");
    expect(ids.rows.map((r) => r.span_id)).toEqual(["s1", "s2"]);
  });

  it("keeps_the_same_span_id_apart_in_two_workspaces", async () => {
    const { db, repo } = await repository("workspaces");

    await repo.save([span({ spanId: "s1", traceId: "t1" })], "ws-a");
    await repo.save([span({ spanId: "s1", traceId: "t1" })], "ws-b");

    expect(await count(db.pool)).toBe(2);
  });

  it("stores_once_a_span_two_requests_send_at_the_same_time", async () => {
    const { db, repo } = await repository("race");

    await Promise.all(
      Array.from({ length: 8 }, () => repo.save([span({ spanId: "s1", traceId: "t1" })])),
    );

    expect(await count(db.pool)).toBe(1);
  });
});

suite("retention: spans leave with their partition", () => {
  const NOW = new Date();
  const weeksAgo = (n: number): Date => new Date(NOW.getTime() - n * 7 * DAY_MS);

  async function repository(label: string): Promise<{ db: IsolatedDatabase; repo: DrizzleSpanRepository }> {
    const db = await isolatedDatabase(label);
    await migrate(drizzle(db.pool), { migrationsFolder: MIGRATIONS });
    // Weekly partitions from ten weeks ago to next week, with no hole.
    for (let n = 10; n >= 0; n -= 1) await ensureSpanPartitions(db.pool, weeksAgo(n), "week");
    return { db, repo: new DrizzleSpanRepository(drizzle(db.pool)) };
  }

  /** Ingests a trace and moves it, spans and last ingest alike, to `at`. */
  async function ingestAt(db: IsolatedDatabase, repo: DrizzleSpanRepository, traceId: string, spanIds: string[], at: Date) {
    await repo.save(spanIds.map((spanId) => span({ spanId, traceId })));
    await db.pool.query("UPDATE spans SET ingested_at = $1 WHERE trace_id = $2", [at, traceId]);
    await db.pool.query("UPDATE traces SET updated_at = $1 WHERE trace_id = $2", [at, traceId]);
  }

  it("drops_the_partitions_that_ended_before_the_cutoff", async () => {
    const { db, repo } = await repository("drop");
    await ingestAt(db, repo, "t-old", ["o1", "o2"], weeksAgo(8));
    await ingestAt(db, repo, "t-fresh", ["f1"], weeksAgo(1));
    const [oldPartition] = await partitionOf(db.pool, "o1");

    const stats = await repo.prune(weeksAgo(4));

    expect(await partitionNames(db.pool)).not.toContain(oldPartition);
    expect(stats.spanPartitionsDropped).toBeGreaterThanOrEqual(1);
    expect(stats.spansDeleted).toBe(2);
    expect(stats.tracesDeleted).toBe(1);
    const left = await db.pool.query("SELECT span_id FROM spans ORDER BY 1");
    expect(left.rows.map((r) => r.span_id)).toEqual(["f1"]);
  });

  it("moves_the_cutoff_back_to_the_partition_bound_so_no_span_is_deleted_as_a_row", async () => {
    const { db, repo } = await repository("floor");
    const requested = weeksAgo(4);
    // Ingested inside the week that contains the cutoff, before the cutoff itself.
    const boundaryWeekStart = (
      await db.pool.query(
        `SELECT max((regexp_match(pg_get_expr(c.relpartbound, c.oid), 'FROM \\(''([^'']+)''\\)'))[1]::timestamptz) AS start
         FROM pg_inherits i JOIN pg_class c ON c.oid = i.inhrelid
         WHERE i.inhparent = 'public.spans'::regclass
           AND (regexp_match(pg_get_expr(c.relpartbound, c.oid), 'FROM \\(''([^'']+)''\\)'))[1]::timestamptz <= $1`,
        [requested],
      )
    ).rows[0].start as Date;
    await ingestAt(db, repo, "t-boundary", ["b1"], new Date(boundaryWeekStart.getTime() + 60_000));

    const stats = await repo.prune(requested);

    expect(stats.cutoff).toBe(boundaryWeekStart.toISOString());
    expect(stats.tracesDeleted).toBe(0);
    expect(await partitionOf(db.pool, "b1")).toHaveLength(1);
  });

  it("keeps_the_default_partition", async () => {
    const { db, repo } = await repository("default");

    await repo.prune(weeksAgo(1));

    expect(await partitionNames(db.pool)).toContain("spans_default");
  });

  it("deletes_as_rows_the_spans_of_a_stale_trace_that_sit_in_a_partition_still_in_use", async () => {
    const { db, repo } = await repository("rows");
    // Last ingest long ago, yet one span sits in the current partition: only a row
    // delete can reach it.
    await repo.save([span({ spanId: "s1", traceId: "t-stale" })]);
    await db.pool.query("UPDATE traces SET updated_at = $1 WHERE trace_id = 't-stale'", [weeksAgo(8)]);

    const stats = await repo.prune(weeksAgo(4));

    expect(stats.spansDeleted).toBe(1);
    expect(stats.tracesDeleted).toBe(1);
  });

  it("removes_the_old_spans_of_a_trace_that_is_still_receiving_spans", async () => {
    const { db, repo } = await repository("live");
    await repo.save([span({ spanId: "early", traceId: "t-live" }), span({ spanId: "late", traceId: "t-live" })]);
    await db.pool.query("UPDATE spans SET ingested_at = $1 WHERE span_id = 'early'", [weeksAgo(8)]);

    const stats = await repo.prune(weeksAgo(4));

    // The trace is not stale, so it stays; what it ingested before the window does not.
    expect(stats.tracesDeleted).toBe(0);
    const left = await db.pool.query("SELECT span_id FROM spans ORDER BY 1");
    expect(left.rows.map((r) => r.span_id)).toEqual(["late"]);
  });

  it("refuses_to_run_as_a_role_row_security_hides_other_workspaces_from", async () => {
    const db = await isolatedDatabase("guard", "spans_owner_probe");
    await migrate(drizzle(db.pool), { migrationsFolder: MIGRATIONS });
    for (let n = 10; n >= 0; n -= 1) await ensureSpanPartitions(db.pool, weeksAgo(n), "week");
    const repo = new DrizzleSpanRepository(drizzle(db.pool));
    const before = await partitionNames(db.pool);

    await expect(repo.prune(weeksAgo(4))).rejects.toThrow(RetentionRowSecurityError);

    // Dropping partitions while the traces stay hidden would leave traces with no spans.
    expect(await partitionNames(db.pool)).toEqual(before);
  });
});

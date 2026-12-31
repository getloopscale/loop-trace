import { afterEach, describe, expect, it } from "vitest";

import { migrationsBefore, migrationsThrough, productionOwnerDatabase } from "./production-owner.test-support.js";

/**
 * Migrations 0048 and 0050 recompute stored traces from their spans. Production applies them as
 * the owner of the tables, which forced row level security confines to no workspace, so their
 * updates matched no row and were recorded as applied (#136). Migrating as that owner must still
 * bring every trace of every workspace to the rules ingest applies now, and leave the tables as
 * confined as before.
 */

const PG_URI = process.env["LOOPTRACE_PG_URI"];
const FIRST_DATA_MIGRATION = "0048_trace_bounds_from_root_spans";
/** The migration that runs both recomputes again for every workspace, replayed below. */
const LAST_DATA_MIGRATION = "0051_recompute_traces_past_row_security";
const suite = PG_URI ? describe : describe.skip;

const cleanups: Array<() => Promise<void>> = [];

afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

const SEED = `
  INSERT INTO spans (workspace_id, span_id, trace_id, parent_span_id, name, start_time_unix_nano, end_time_unix_nano, status_code, ingested_at) VALUES
    ('ws-a', 'root', 't-recovered', NULL, 'builder pass', '1700000000000000000', '1700000194000000000', '1', now()),
    ('ws-a', 'step', 't-recovered', 'root', 'shell step', '1700000001000000000', '1700000002000000000', '2', now()),
    ('ws-a', 'verdict', 't-recovered', 'root', 'efficiency', '1700500000000000000', '1700500000000000000', NULL, now()),
    ('ws-b', 'root', 't-recovered', NULL, 'builder pass', '1700000000000000000', '1700000050000000000', NULL, now()),
    ('ws-b', 'step', 't-recovered', 'root', 'tool call', '1700000001000000000', '1700000002000000000', 'ERROR', now()),
    ('ws-b', 'fail-root', 't-failed', NULL, 'builder pass', '1700000000000000000', '1700000001000000000', 'STATUS_CODE_ERROR', now()),
    ('ws-b', 'orphan', 't-rootless', 'gone', 'step', '1700000001000000000', '1700000009000000000', 'ERROR', now());
  INSERT INTO traces (workspace_id, trace_id, name, start_time_unix_nano, end_time_unix_nano, status_code, updated_at) VALUES
    ('ws-a', 't-recovered', 'builder pass', '1700000000000000000', '1700500000000000000', 'error', now()),
    ('ws-b', 't-recovered', 'builder pass', '1700000000000000000', '1700000050000000000', 'error', now()),
    ('ws-b', 't-failed', 'builder pass', '1700000000000000000', '1700000001000000000', 'error', now()),
    ('ws-b', 't-rootless', 'step', '1700000001000000000', '1700000009000000000', 'error', now());
`;

const READ_TRACES = `
  SELECT workspace_id, trace_id, status_code, error_span_count, end_time_unix_nano
    FROM traces ORDER BY workspace_id, trace_id`;

const EXPECTED = [
  { workspace_id: "ws-a", trace_id: "t-recovered", status_code: "ok", error_span_count: 1, end_time_unix_nano: "1700000194000000000" },
  { workspace_id: "ws-b", trace_id: "t-failed", status_code: "error", error_span_count: 1, end_time_unix_nano: "1700000001000000000" },
  { workspace_id: "ws-b", trace_id: "t-recovered", status_code: "ok", error_span_count: 1, end_time_unix_nano: "1700000050000000000" },
  { workspace_id: "ws-b", trace_id: "t-rootless", status_code: "error", error_span_count: 1, end_time_unix_nano: "1700000009000000000" },
];

suite("data migrations under forced row level security", () => {
  it("recompute the traces of every workspace when the owner that migrates sees none of them", async () => {
    const db = await productionOwnerDatabase(PG_URI as string, cleanups);
    await db.migrate(migrationsBefore(FIRST_DATA_MIGRATION, cleanups));
    await db.admin.query(SEED);

    // The production setup: the owner, with no workspace set, sees no trace and no span.
    const seen = await db.owner.query<{ traces: number; spans: number }>(
      "SELECT (SELECT count(*) FROM traces)::int AS traces, (SELECT count(*) FROM spans)::int AS spans",
    );
    expect(seen.rows[0]).toEqual({ traces: 0, spans: 0 });

    await db.migrate();

    const { rows } = await db.admin.query(READ_TRACES);
    expect(rows).toEqual(EXPECTED);
  });

  it("leave traces and spans forced and the owner confined once they are done", async () => {
    const db = await productionOwnerDatabase(PG_URI as string, cleanups);
    await db.migrate(migrationsBefore(FIRST_DATA_MIGRATION, cleanups));
    await db.admin.query(SEED);

    await db.migrate();

    // `spans` is partitioned (0035), and each partition carries the forced policy of its own.
    const unforced = await db.admin.query<{ relname: string }>(
      `SELECT c.relname FROM pg_class c
        WHERE c.relnamespace = 'public'::regnamespace
          AND (c.relname IN ('traces', 'spans')
               OR c.oid IN (SELECT inhrelid FROM pg_inherits WHERE inhparent = 'public.spans'::regclass))
          AND NOT (c.relrowsecurity AND c.relforcerowsecurity)`,
    );
    expect(unforced.rows).toEqual([]);
    const seen = await db.owner.query<{ traces: number; spans: number }>(
      "SELECT (SELECT count(*) FROM traces)::int AS traces, (SELECT count(*) FROM spans)::int AS spans",
    );
    expect(seen.rows[0]).toEqual({ traces: 0, spans: 0 });
  });

  it("change nothing when they run again over traces already recomputed", async () => {
    const db = await productionOwnerDatabase(PG_URI as string, cleanups);
    await db.migrate(migrationsBefore(FIRST_DATA_MIGRATION, cleanups));
    await db.admin.query(SEED);
    await db.migrate();
    const before = await db.admin.query("SELECT workspace_id, trace_id, xmin::text AS version FROM traces ORDER BY 1, 2");

    // Drizzle applies a migration once; replaying it is what an operator would do by hand. Later
    // migrations are forgotten too, since Drizzle applies only what is newer than its newest record,
    // and the replay stops at the data migration so it is the only one that runs again.
    const through = migrationsThrough(LAST_DATA_MIGRATION, cleanups);
    await db.admin.query(
      "DELETE FROM drizzle.__drizzle_migrations WHERE id NOT IN (SELECT id FROM drizzle.__drizzle_migrations ORDER BY id LIMIT $1)",
      [through.count - 1],
    );
    await db.migrate(through.folder);
    const recorded = await db.admin.query<{ n: number }>("SELECT count(*)::int AS n FROM drizzle.__drizzle_migrations");
    expect(recorded.rows[0]?.n).toBe(through.count);

    const after = await db.admin.query("SELECT workspace_id, trace_id, xmin::text AS version FROM traces ORDER BY 1, 2");
    expect(after.rows).toEqual(before.rows);
    expect((await db.admin.query(READ_TRACES)).rows).toEqual(EXPECTED);
  });
});

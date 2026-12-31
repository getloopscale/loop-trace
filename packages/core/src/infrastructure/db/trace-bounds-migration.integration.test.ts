import { afterEach, describe, expect, it } from "vitest";

import { migrationsBefore, productionOwnerDatabase } from "./production-owner.test-support.js";

/**
 * A trace stored before #111 has bounds over every span, so an evaluation span sent days later
 * is its end. Migrating must give it the bounds of its root spans, the rule ingest applies now,
 * and leave a trace with no root span as it was.
 */

const PG_URI = process.env["LOOPTRACE_PG_URI"];
const BOUNDS_MIGRATION = "0048_trace_bounds_from_root_spans";
const suite = PG_URI ? describe : describe.skip;

const cleanups: Array<() => Promise<void>> = [];

afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

suite("migration: trace bounds come from the root spans", () => {
  it("recomputes a stretched trace and leaves a rootless one alone", async () => {
    // As production migrates: the owner, confined by forced row level security (#136).
    const db = await productionOwnerDatabase(PG_URI as string, cleanups);
    await db.migrate(migrationsBefore(BOUNDS_MIGRATION, cleanups));
    await db.admin.query(`
      INSERT INTO spans (span_id, trace_id, parent_span_id, name, start_time_unix_nano, end_time_unix_nano, ingested_at) VALUES
        ('root', 't-evaluated', NULL, 'builder pass', '1700000000000000000', '1700000194000000000', now()),
        ('verdict', 't-evaluated', 'root', 'efficiency', '1700500000000000000', '1700500000000000000', now()),
        ('orphan', 't-rootless', 'gone', 'step', '1700000001000000000', '1700000009000000000', now());
      INSERT INTO traces (trace_id, name, start_time_unix_nano, end_time_unix_nano, updated_at) VALUES
        ('t-evaluated', 'builder pass', '1700000000000000000', '1700500000000000000', now()),
        ('t-rootless', 'step', '1700000001000000000', '1700000009000000000', now());
    `);

    await db.migrate();

    const { rows } = await db.admin.query<{ trace_id: string; start_time_unix_nano: string; end_time_unix_nano: string }>(
      "SELECT trace_id, start_time_unix_nano, end_time_unix_nano FROM traces ORDER BY trace_id",
    );
    expect(rows).toEqual([
      { trace_id: "t-evaluated", start_time_unix_nano: "1700000000000000000", end_time_unix_nano: "1700000194000000000" },
      { trace_id: "t-rootless", start_time_unix_nano: "1700000001000000000", end_time_unix_nano: "1700000009000000000" },
    ]);
  });
});

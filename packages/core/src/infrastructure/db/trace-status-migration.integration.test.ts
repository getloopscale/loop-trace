import { afterEach, describe, expect, it } from "vitest";

import { migrationsBefore, productionOwnerDatabase } from "./production-owner.test-support.js";

/**
 * A trace stored before #126 is `error` when any of its spans errored, so an agent that recovered
 * from a failed tool call reads as a failed run. Migrating must give it the status of its root
 * spans, the rule ingest applies now, keep a trace with no root span on the old rule, and count
 * the errored spans of every trace.
 */

const PG_URI = process.env["LOOPTRACE_PG_URI"];
const STATUS_MIGRATION = "0050_trace_status_from_root_spans";
const suite = PG_URI ? describe : describe.skip;

const cleanups: Array<() => Promise<void>> = [];

afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

suite("migration: trace status comes from the root spans", () => {
  it("recomputes the status of a trace with a root span and counts every trace's errored spans", async () => {
    // As production migrates: the owner, confined by forced row level security (#136).
    const db = await productionOwnerDatabase(PG_URI as string, cleanups);
    await db.migrate(migrationsBefore(STATUS_MIGRATION, cleanups));
    await db.admin.query(`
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

    await db.migrate();

    const { rows } = await db.admin.query<{ trace_id: string; status_code: string; error_span_count: number }>(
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

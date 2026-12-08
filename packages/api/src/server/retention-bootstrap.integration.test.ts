import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { createPool } from "@looptrace/core/infra";
import type pg from "pg";

import { bootstrap } from "./index.js";

/**
 * Integration test for the M23 retention wiring in `bootstrap` (composition root):
 * the opt-in sweep starts ONLY when `LOOPTRACE_RETENTION_DAYS` is set, and the
 * returned `stop` is always a callable no-op when disabled. Gated by LOOPTRACE_PG_URI.
 */
const PG_URI = process.env["LOOPTRACE_PG_URI"];
const suite = PG_URI ? describe : describe.skip;

/**
 * The intervals registered at the default sweep period. Bootstrap also registers the
 * hourly check of the spans partitions, which is not what these tests are about.
 */
const DEFAULT_SWEEP_MS = 6 * 3_600_000;
function sweepIntervals(setI: { mock: { calls: unknown[][] } }): unknown[][] {
  return setI.mock.calls.filter(([, ms]) => ms === DEFAULT_SWEEP_MS);
}

suite("bootstrap retention wiring (integration, M23 T3.1)", () => {
  let pool: pg.Pool;

  beforeAll(() => {
    pool = createPool(PG_URI as string);
  });
  afterEach(() => {
    delete process.env["LOOPTRACE_RETENTION_DAYS"];
    vi.restoreAllMocks();
  });
  afterAll(async () => {
    await pool.end();
  });

  it("bootstrap_no_sweep_when_retention_disabled", async () => {
    delete process.env["LOOPTRACE_RETENTION_DAYS"];
    const setI = vi.spyOn(global, "setInterval");
    const { stop, pool: bootPool } = await bootstrap(PG_URI as string);
    // no retention window → no sweep interval registered; stop is callable
    expect(sweepIntervals(setI)).toHaveLength(0);
    expect(() => stop()).not.toThrow();
    await bootPool.end();
  });

  it("bootstrap_creates_the_spans_partition_for_the_present", async () => {
    const { stop, pool: bootPool } = await bootstrap(PG_URI as string);
    try {
      // A row ingested now has a partition of its own to land in, not the default one.
      const res = await pool.query(
        `SELECT c.relname::text AS name
         FROM pg_inherits i JOIN pg_class c ON c.oid = i.inhrelid
         WHERE i.inhparent = 'public.spans'::regclass
           AND pg_get_expr(c.relpartbound, c.oid) <> 'DEFAULT'
           AND (regexp_match(pg_get_expr(c.relpartbound, c.oid), 'FROM \\(''([^'']+)''\\)'))[1]::timestamptz <= now()
           AND (regexp_match(pg_get_expr(c.relpartbound, c.oid), 'TO \\(''([^'']+)''\\)'))[1]::timestamptz > now()`,
      );
      expect(res.rows).toHaveLength(1);
    } finally {
      stop();
      await bootPool.end();
    }
  });

  it("bootstrap_starts_sweep_when_retention_enabled", async () => {
    process.env["LOOPTRACE_RETENTION_DAYS"] = "90";
    const setI = vi.spyOn(global, "setInterval");
    const { stop, pool: bootPool } = await bootstrap(PG_URI as string);
    // a retention window → exactly one sweep interval registered
    expect(sweepIntervals(setI)).toHaveLength(1);
    stop(); // clears the interval — no leaked timer
    await bootPool.end();
  });
});

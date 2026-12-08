/**
 * The time partitions of `spans` (migration 0035).
 *
 * `spans` is partitioned by RANGE on `ingested_at`. The image the database runs ships
 * neither pg_partman nor pg_cron, so the server creates the partitions for the time ahead
 * itself: once on boot and then on a timer (`ensureSpanPartitions`). `spans_default` takes
 * any row no partition accepts, so a late or failed run costs nothing but a move of those
 * rows the next time it succeeds.
 *
 * HOW WIDE A PARTITION IS. A query on `spans` that carries no bound on `ingested_at` (the
 * read of one trace, the aggregate recomputed on every ingest) opens every partition to
 * plan. Measured on PostgreSQL 19.0 with the nine indexes of this table, that costs about
 * 0.2 ms per partition per query: 5 ms with 30 partitions, 66 ms with 400. Daily partitions
 * would put that on the ingest path of anyone keeping three months. So:
 *
 *   - retention configured → one partition per ISO week. Dropping whole weeks keeps data
 *     at most seven days past the window, and a year is 52 partitions.
 *   - retention not configured → one partition per month. Nothing is ever dropped, so the
 *     only thing the width decides is how fast the count grows.
 *
 * The widths may mix: bounds are read from the catalog and a new partition covers only
 * the time no existing one covers. Every bound is 00:00 UTC.
 */
import type pg from "pg";

export type SpanPartitionGranularity = "week" | "month";

/** A half-open span of time, `from` included and `to` excluded. */
export interface TimeRange {
  from: Date;
  to: Date;
}

/** One partition of `spans`. `from` null is MINVALUE, `to` null is MAXVALUE. */
export interface SpanPartition {
  name: string;
  from: Date | null;
  to: Date | null;
  isDefault: boolean;
}

const DAY_MS = 86_400_000;

/**
 * Lists the partitions of `spans` with their bounds as epoch milliseconds, which survive
 * any driver's handling of timestamps. The bound text is cast back by the session that
 * printed it, so the session's time zone cancels out.
 */
export const LIST_SPAN_PARTITIONS_SQL = `
  SELECT name,
         bound = 'DEFAULT' AS is_default,
         (extract(epoch FROM (regexp_match(bound, 'FROM \\(''([^'']+)''\\)'))[1]::timestamptz) * 1000)::float8 AS from_ms,
         (extract(epoch FROM (regexp_match(bound, 'TO \\(''([^'']+)''\\)'))[1]::timestamptz) * 1000)::float8 AS to_ms
  FROM (
    SELECT c.relname::text AS name, pg_get_expr(c.relpartbound, c.oid) AS bound
    FROM pg_inherits i
    JOIN pg_class c ON c.oid = i.inhrelid
    WHERE i.inhparent = 'public.spans'::regclass
  ) partitions
  ORDER BY name
`;

interface SpanPartitionRow {
  name: string;
  is_default: boolean;
  from_ms: number | null;
  to_ms: number | null;
}

export function toSpanPartitions(rows: readonly unknown[]): SpanPartition[] {
  return (rows as SpanPartitionRow[]).map((r) => ({
    name: r.name,
    isDefault: r.is_default,
    from: r.from_ms == null ? null : new Date(r.from_ms),
    to: r.to_ms == null ? null : new Date(r.to_ms),
  }));
}

/** The week (Monday 00:00 UTC) or the month (day 1, 00:00 UTC) that contains `at`. */
export function partitionBucket(at: Date, granularity: SpanPartitionGranularity): TimeRange {
  if (granularity === "month") {
    const from = new Date(Date.UTC(at.getUTCFullYear(), at.getUTCMonth(), 1));
    const to = new Date(Date.UTC(at.getUTCFullYear(), at.getUTCMonth() + 1, 1));
    return { from, to };
  }
  const midnight = Date.UTC(at.getUTCFullYear(), at.getUTCMonth(), at.getUTCDate());
  const daysSinceMonday = (new Date(midnight).getUTCDay() + 6) % 7;
  const from = new Date(midnight - daysSinceMonday * DAY_MS);
  return { from, to: new Date(from.getTime() + 7 * DAY_MS) };
}

/** The parts of `wanted` that no partition covers, oldest first. */
export function uncoveredRanges(wanted: TimeRange, existing: readonly SpanPartition[]): TimeRange[] {
  const covering = existing
    .filter((p) => !p.isDefault)
    .map((p) => ({
      from: p.from?.getTime() ?? Number.NEGATIVE_INFINITY,
      to: p.to?.getTime() ?? Number.POSITIVE_INFINITY,
    }))
    .sort((a, b) => a.from - b.from);

  const gaps: TimeRange[] = [];
  let cursor = wanted.from.getTime();
  const end = wanted.to.getTime();
  for (const c of covering) {
    if (c.to <= cursor) continue;
    if (c.from >= end) break;
    if (c.from > cursor) gaps.push({ from: new Date(cursor), to: new Date(c.from) });
    cursor = Math.max(cursor, c.to);
    if (cursor >= end) break;
  }
  if (cursor < end) gaps.push({ from: new Date(cursor), to: new Date(end) });
  return gaps;
}

/** `spans_p20261130` for a partition that starts on 2026-11-30 UTC. */
export function spanPartitionName(from: Date): string {
  return `spans_p${from.toISOString().slice(0, 10).replaceAll("-", "")}`;
}

/** How far before the requested cutoff a partition bound may be and still replace it. */
const MAX_CUTOFF_FLOOR_MS = 7 * DAY_MS;

/**
 * The cutoff retention applies, given the one it was asked for.
 *
 * When a partition ends within the seven days before the requested cutoff, the cutoff
 * moves back to that bound. A trace is stale when its last ingest is before the cutoff,
 * and no span is ingested after its trace's last ingest, so every span of a stale trace
 * then sits in a partition that ends at or before the cutoff and leaves with it: nothing
 * is deleted row by row. Without such a bound (monthly partitions, or the one holding the
 * rows that predate partitioning) the requested cutoff stands and the spans of stale
 * traces are deleted as rows.
 */
export function effectiveRetentionCutoff(requested: Date, partitions: readonly SpanPartition[]): Date {
  const requestedMs = requested.getTime();
  let floor: number | null = null;
  for (const p of partitions) {
    if (p.isDefault || p.to == null) continue;
    const bound = p.to.getTime();
    if (bound <= requestedMs && (floor == null || bound > floor)) floor = bound;
  }
  if (floor != null && requestedMs - floor <= MAX_CUTOFF_FLOOR_MS) return new Date(floor);
  return requested;
}

/** The partitions that hold nothing ingested at or after `cutoff`. */
export function partitionsEndingBy(cutoff: Date, partitions: readonly SpanPartition[]): SpanPartition[] {
  return partitions.filter((p) => !p.isDefault && p.to != null && p.to.getTime() <= cutoff.getTime());
}

/** Raised when a partition cannot be created; the message names the partition and why. */
export class SpanPartitionError extends Error {
  constructor(message: string, options?: { cause?: unknown }) {
    super(message, options);
    this.name = "SpanPartitionError";
  }
}

/** The advisory lock whoever creates or drops a partition of `spans` holds meanwhile. */
export const SPAN_PARTITIONS_LOCK_KEY = "looptrace:span-partitions";

/**
 * How long creating or dropping a partition waits for a table lock before giving up until the
 * next run. Both take an ACCESS EXCLUSIVE lock, and a lock request that waits holds up every
 * ingest and read queued behind it (#41).
 */
export const SPAN_PARTITION_LOCK_TIMEOUT = "5s";

/**
 * Creates the partitions that cover the current week or month and the next one, and
 * returns the names it created (none when they already exist).
 *
 * Safe with several servers on one database: an advisory lock serializes them and the
 * second finds nothing left to cover. It must run as the owner of `spans`, the only role
 * that may attach a partition.
 */
export async function ensureSpanPartitions(
  pool: pg.Pool,
  now: Date,
  granularity: SpanPartitionGranularity,
): Promise<string[]> {
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    await client.query("SELECT pg_advisory_xact_lock(hashtext($1))", [SPAN_PARTITIONS_LOCK_KEY]);
    // Set after the advisory lock, which waits for another server on purpose; this bounds the
    // table locks the partition DDL takes.
    await client.query(`SET LOCAL lock_timeout = '${SPAN_PARTITION_LOCK_TIMEOUT}'`);
    const existing = toSpanPartitions((await client.query(LIST_SPAN_PARTITIONS_SQL)).rows);

    const current = partitionBucket(now, granularity);
    const next = partitionBucket(current.to, granularity);
    const gaps = [...uncoveredRanges(current, existing), ...uncoveredRanges(next, existing)];

    const created: string[] = [];
    for (const gap of gaps) {
      created.push(await createSpanPartition(client, gap));
    }
    await client.query("COMMIT");
    return created;
  } catch (err) {
    await client.query("ROLLBACK").catch(() => {
      // The connection is already broken; the release below discards it and the
      // original error is the one worth reporting.
    });
    throw err;
  } finally {
    client.release();
  }
}

async function createSpanPartition(client: pg.PoolClient, range: TimeRange): Promise<string> {
  const name = spanPartitionName(range.from);
  const from = range.from.toISOString();
  const to = range.to.toISOString();

  const taken = await client.query("SELECT to_regclass($1) IS NOT NULL AS taken", [`public.${name}`]);
  if (taken.rows[0].taken === true) {
    throw new SpanPartitionError(
      `cannot create the spans partition for ${from} to ${to}: a relation named ${name} exists ` +
        "and is not a partition of spans. Drop or rename it.",
    );
  }

  // Built apart and attached, so the rows the default partition holds for this range can
  // move in first. PostgreSQL refuses a partition whose range the default has rows in.
  await client.query(
    `CREATE TABLE public."${name}" (LIKE public.spans INCLUDING DEFAULTS INCLUDING GENERATED INCLUDING STORAGE INCLUDING COMPRESSION)`,
  );
  await client.query("LOCK TABLE public.spans_default IN ACCESS EXCLUSIVE MODE");
  // Forced row security would hide the rows from the owner, who has no workspace here.
  await client.query("ALTER TABLE public.spans_default NO FORCE ROW LEVEL SECURITY");
  const columns = (
    await client.query(
      `SELECT string_agg(quote_ident(attname), ', ' ORDER BY attnum) AS list
       FROM pg_attribute
       WHERE attrelid = 'public.spans'::regclass AND attnum > 0 AND NOT attisdropped AND attgenerated = ''`,
    )
  ).rows[0].list as string;
  await client.query(
    `WITH moved AS (
       DELETE FROM public.spans_default WHERE ingested_at >= $1 AND ingested_at < $2 RETURNING ${columns}
     )
     INSERT INTO public."${name}" (${columns}) SELECT ${columns} FROM moved`,
    [from, to],
  );
  await client.query("ALTER TABLE public.spans_default FORCE ROW LEVEL SECURITY");
  await client.query(
    `ALTER TABLE public.spans ATTACH PARTITION public."${name}" FOR VALUES FROM ('${from}') TO ('${to}')`,
  );

  // The policies of `spans` apply only to statements that name `spans`. The partition
  // carries its own, so naming it directly is confined the same way.
  await client.query(`ALTER TABLE public."${name}" ENABLE ROW LEVEL SECURITY`);
  await client.query(`ALTER TABLE public."${name}" FORCE ROW LEVEL SECURITY`);
  await client.query(
    `CREATE POLICY spans_workspace_isolation ON public."${name}"
       USING      (workspace_id = current_setting('app.workspace_id', true))
       WITH CHECK (workspace_id = current_setting('app.workspace_id', true))`,
  );
  const worker = await client.query("SELECT 1 FROM pg_roles WHERE rolname = 'looptrace_worker'");
  if (worker.rowCount === 1) {
    await client.query(
      `CREATE POLICY spans_worker_cross_workspace ON public."${name}"
         TO looptrace_worker USING (true) WITH CHECK (true)`,
    );
  }
  return name;
}

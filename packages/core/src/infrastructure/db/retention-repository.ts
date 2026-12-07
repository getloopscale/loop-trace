/**
 * M99 (audit B-M1) — the RetentionRepository role (M23 system-wide age-based prune), extracted from
 * the god-adapter into its own file. Pure function over the shared Drizzle `db` handle; the facade
 * delegates. Behavior-preserving: the cascade SQL + transaction moved verbatim; the retention tests
 * are the proof.
 */
import { sql } from "drizzle-orm";
import { drizzle, type NodePgDatabase } from "drizzle-orm/node-postgres";
import type pg from "pg";

import type { PruneStats } from "../../domain/observability/retention.js";
import {
  effectiveRetentionCutoff,
  LIST_SPAN_PARTITIONS_SQL,
  partitionsEndingBy,
  SPAN_PARTITIONS_LOCK_KEY,
  toSpanPartitions,
} from "./span-partitions.js";

/**
 * Raised when retention runs as a role that row security confines to one workspace, or to
 * none. Retention spans every workspace: under such a role the trace deletes match no row
 * and report zero, while dropping a partition, which row security does not govern, would
 * still remove the spans and leave their traces behind.
 */
export class RetentionRowSecurityError extends Error {
  constructor(role: string) {
    super(
      `retention cannot run as ${role}: row security on traces is active for this role and ` +
        "no policy lets it see every workspace, so it would drop span partitions and delete " +
        "no trace. Run it as a role that bypasses row security, or as one a policy with " +
        "USING (true) names (looptrace_worker in migration 0033).",
    );
    this.name = "RetentionRowSecurityError";
  }
}

async function assertSeesEveryWorkspace(db: NodePgDatabase): Promise<void> {
  const res = await db.execute(sql`
    SELECT current_user::text AS role,
           row_security_active('public.traces') AS confined,
           EXISTS (
             SELECT 1 FROM pg_policy p
             WHERE p.polrelid = 'public.traces'::regclass
               AND p.polcmd IN ('*', 'd')
               AND pg_get_expr(p.polqual, p.polrelid) = 'true'
               AND EXISTS (
                 SELECT 1 FROM unnest(p.polroles) r
                 WHERE r = 0 OR pg_has_role(current_user, r, 'MEMBER')
               )
           ) AS crosses
  `);
  const row = res.rows[0] as { role: string; confined: boolean; crosses: boolean };
  if (row.confined && !row.crosses) throw new RetentionRowSecurityError(row.role);
}

/**
 * Refuses, with {@link RetentionRowSecurityError}, a connection on which retention would see
 * only part of the data. The server runs it once at boot when retention is on, so a
 * deployment that cannot prune fails to start instead of logging a failed sweep every few
 * hours (#18).
 */
export async function assertRetentionSeesEveryWorkspace(pool: pg.Pool): Promise<void> {
  await assertSeesEveryWorkspace(drizzle(pool));
}

/** How long a drop waits for the lock on `spans` before giving up until the next sweep. */
const DROP_LOCK_TIMEOUT = "5s";

/**
 * Drops one partition of `spans` and returns how many rows it held.
 *
 * Its own short transaction: the drop takes an exclusive lock on `spans`, which ingestion
 * queues behind, so it must not wait in the transaction that runs the long deletes. With
 * the timeout, a drop that cannot get the lock fails and the next sweep tries again.
 */
async function dropSpanPartition(db: NodePgDatabase, name: string): Promise<number> {
  const quoted = `public."${name.replaceAll('"', '""')}"`;
  return db.transaction(async (tx) => {
    // The lock the partition creator takes: one sweep at a time changes the partitions,
    // so a second server sweeping now finds this one gone and counts nothing.
    await tx.execute(sql`SELECT pg_advisory_xact_lock(hashtext(${SPAN_PARTITIONS_LOCK_KEY}))`);
    const present = await tx.execute(sql`SELECT to_regclass(${quoted}) IS NOT NULL AS present`);
    if ((present.rows[0] as { present: boolean }).present !== true) return 0;
    await tx.execute(sql.raw(`SET LOCAL lock_timeout = '${DROP_LOCK_TIMEOUT}'`));
    const counted = await tx.execute(sql.raw(`SELECT count(*)::float8 AS n FROM ${quoted}`));
    await tx.execute(sql.raw(`DROP TABLE ${quoted}`));
    return (counted.rows[0] as { n: number }).n;
  });
}

export async function prune(db: NodePgDatabase, olderThan: Date): Promise<PruneStats> {
  await assertSeesEveryWorkspace(db);

  // Spans first, by whole partition (migration 0035). The cutoff moves back to a partition
  // bound when one is near, so the row deletes below find nothing left to do for spans;
  // see effectiveRetentionCutoff. A span older than the cutoff leaves with its partition
  // even when its trace is still receiving spans: retention of spans is by ingestion time.
  const partitions = toSpanPartitions((await db.execute(sql.raw(LIST_SPAN_PARTITIONS_SQL))).rows);
  const applied = effectiveRetentionCutoff(olderThan, partitions);
  const ended = partitionsEndingBy(applied, partitions);
  let spansDropped = 0;
  for (const partition of ended) {
    spansDropped += await dropSpanPartition(db, partition.name);
  }

  // M23 trace-granular hard-delete cascade, atomic in one transaction (the tables have NO DB foreign
  // keys — so each dependent table is cleaned explicitly). Order: delete spans/tags/replay of stale
  // traces FIRST (the `stale` subquery reads `traces` while it still holds those rows), THEN the stale
  // traces, THEN now-orphaned sessions.
  const cutoff = applied.toISOString();
  const rowCount = (r: { rowCount: number | null }): number => r.rowCount ?? 0;
  return db.transaction(async (tx) => {
    // M22: the stale set is keyed by BOTH (workspace_id, trace_id) so a stale trace in one workspace
    // never cascades a delete onto a same-trace_id row in another. Retention itself is system-wide
    // (age-based operator policy) — only the cascade is workspace-precise.
    const stale = sql`(SELECT workspace_id, trace_id FROM traces WHERE updated_at < ${cutoff})`;
    // What the dropped partitions did not take: spans of a stale trace in a partition
    // that has not ended (the one holding rows from before partitioning, a monthly one,
    // the default one).
    const spansRes = await tx.execute(sql`DELETE FROM spans WHERE (workspace_id, trace_id) IN ${stale}`);
    const tagsRes = await tx.execute(sql`DELETE FROM trace_tags WHERE (workspace_id, trace_id) IN ${stale}`);
    const replayRes = await tx.execute(sql`DELETE FROM replay_sessions WHERE (workspace_id, trace_id) IN ${stale}`);
    // M26/M26b: eval rows + human annotations of stale traces (avoid orphans). Keyed by (workspace_id, trace_id).
    const evalsRes = await tx.execute(sql`DELETE FROM span_evaluations WHERE (workspace_id, trace_id) IN ${stale}`);
    const annotationsRes = await tx.execute(sql`DELETE FROM annotations WHERE (workspace_id, trace_id) IN ${stale}`);
    // M134 (EC-4): auto-eval job rows of stale traces. This table has no FK either, so it must be
    // enumerated here like every sibling — and it matters twice: unbounded growth, plus a completed
    // row outliving its trace would make the dedup constraint a permanent tombstone.
    const evalJobsRes = await tx.execute(sql`DELETE FROM eval_jobs WHERE (workspace_id, trace_id) IN ${stale}`);
    const tracesRes = await tx.execute(sql`DELETE FROM traces WHERE updated_at < ${cutoff}`);
    // EC-1: the `IS NOT NULL` guard is mandatory — a NULL in a NOT IN set makes the whole predicate
    // UNKNOWN and would silently delete ZERO orphans. The (workspace_id, session_id) pair matches the
    // composite sessions PK so a live session in workspace B is never orphan-deleted by workspace A.
    const sessionsRes = await tx.execute(
      sql`DELETE FROM sessions WHERE (workspace_id, session_id) NOT IN (SELECT workspace_id, session_id FROM traces WHERE session_id IS NOT NULL)`,
    );
    return {
      cutoff,
      spansDeleted: spansDropped + rowCount(spansRes),
      spanPartitionsDropped: ended.length,
      tagsDeleted: rowCount(tagsRes),
      replaySessionsDeleted: rowCount(replayRes),
      tracesDeleted: rowCount(tracesRes),
      sessionsDeleted: rowCount(sessionsRes),
      evaluationsDeleted: rowCount(evalsRes),
      annotationsDeleted: rowCount(annotationsRes),
      evalJobsDeleted: rowCount(evalJobsRes),
    };
  });
}

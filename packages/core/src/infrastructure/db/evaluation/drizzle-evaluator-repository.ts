/**
 * M36 — Drizzle adapter for {@link EvaluatorRepository} (D1: separate from the
 * 1553-LoC span repo). Every query is workspace-scoped (M22). Verdict writes upsert
 * the workspace-leading `(workspace_id, span_id, name)` unique so re-runs are
 * idempotent (D2/D6); deleting an evaluator cascades its monitors in one tx (EC-4).
 */
import { and, desc, eq, sql } from "drizzle-orm";
import { drizzle, type NodePgDatabase } from "drizzle-orm/node-postgres";
import pg from "pg";

import { DEFAULT_WORKSPACE_ID } from "../../../domain/principal.js";
import { parsePoolConfig } from "../../../domain/evaluation/evaluator-config.js";
import { NameConflictError, isUniqueViolation } from "../../../domain/errors.js";
import { isUuid } from "../uuid.js";
import type { Evaluator, Monitor, Verdict } from "../../../domain/evaluation/evaluator.js";
import type { MetricReferenceSource } from "../../../domain/evaluation/evaluator-engine.js";
import type {
  CreatedMonitorRecord,
  EvaluatorRepository,
  EvaluatorRecord,
  MonitorDeliveryRecord,
  MonitorRecord, MonitorBreachWindow,
  WebhookHostRecord } from "../../../domain/evaluation/evaluator-repository.js";
import { generateWebhookSecret } from "../../../domain/evaluation/monitor-webhook.js";
import { traceSatisfiesFilterSql } from "./monitor-filter-sql.js";
import { datasetItems, evaluatorCalibrations, evaluators, monitors, monitorWebhookDeliveries, spanEvaluations, webhookHosts } from "../schema.js";

/** The monitor's filter over the verdict `se`, read from the joined monitor row `g` (#115). */
const MONITOR_FILTER = traceSatisfiesFilterSql("g.filter");

/** How many deliveries a monitor's history returns. */
const DELIVERY_HISTORY_LIMIT = 100;

type EvaluatorRow = typeof evaluators.$inferSelect;
type MonitorRow = typeof monitors.$inferSelect;

function toEvaluatorRecord(row: EvaluatorRow): EvaluatorRecord {
  const base = {
    id: row.id,
    name: row.name,
    target: row.target,
    enabled: row.enabled === 1,
    createdAt: row.createdAt.toISOString(),
    // M134 — auto-evaluation. Read back so the ingest hook can decide whether
    // this evaluator wants new traces, at what rate, and for which of them.
    autoEnabled: row.autoEnabled === 1,
    sampling: row.sampling,
    filter: (row.filter ?? []) as unknown[],
    ...(row.passLabel != null ? { passLabel: row.passLabel } : {}),
    ...(row.failLabel != null ? { failLabel: row.failLabel } : {}),
  };
  // `config` is the kind-specific jsonb; the discriminated union is reconstructed.
  return {
    ...base,
    kind: row.kind as EvaluatorRecord["kind"],
    config: row.config,
  } as EvaluatorRecord;
}

function toGuardRecord(row: MonitorRow): MonitorRecord {
  return {
    id: row.id,
    evaluatorId: row.evaluatorId,
    operator: row.operator as MonitorRecord["operator"],
    enabled: row.enabled === 1,
    createdAt: row.createdAt.toISOString(),
    severity: row.severity as MonitorRecord["severity"],
    ...(row.threshold != null ? { threshold: row.threshold } : {}),
    ...(row.labelValue != null ? { labelValue: row.labelValue } : {}),
    ...(row.windowSize != null ? { windowSize: row.windowSize } : {}),
    ...(row.rateThreshold != null ? { rateThreshold: row.rateThreshold } : {}),
    filter: (row.filter ?? []) as MonitorRecord["filter"],
    // The secret is deliberately not read back: it leaves the server only in the create response.
    ...(row.webhookUrl != null ? { webhookUrl: row.webhookUrl } : {}),
  };
}

type DeliveryRow = typeof monitorWebhookDeliveries.$inferSelect;

function toDeliveryRecord(row: DeliveryRow): MonitorDeliveryRecord {
  const pending = row.status === "pending" || row.status === "delivering";
  return {
    id: row.id,
    eventType: row.eventType,
    status: row.status as MonitorDeliveryRecord["status"],
    attempts: row.attempts,
    createdAt: row.createdAt.toISOString(),
    ...(row.lastResponseStatus != null ? { lastResponseStatus: row.lastResponseStatus } : {}),
    ...(row.lastError != null ? { lastError: row.lastError } : {}),
    ...(pending ? { nextAttemptAt: row.nextAttemptAt.toISOString() } : {}),
    ...(row.completedAt != null ? { completedAt: row.completedAt.toISOString() } : {}),
  };
}

export class DrizzleEvaluatorRepository implements EvaluatorRepository, MetricReferenceSource {
  constructor(private readonly db: NodePgDatabase) {}

  async createEvaluator(
    ev: Evaluator,
    workspaceId: string = DEFAULT_WORKSPACE_ID,
  ): Promise<EvaluatorRecord> {
    const values = {
      workspaceId,
      name: ev.name,
      kind: ev.kind,
      target: ev.target,
      config: ev.config,
      passLabel: ev.passLabel ?? null,
      failLabel: ev.failLabel ?? null,
      enabled: ev.enabled ? 1 : 0,
      // M134 — persisted with the same backward-compatible defaults as the
      // column defaults, so an older client that omits them keeps today's
      // behaviour (auto OFF, no judge spend on upgrade).
      autoEnabled: (ev as { autoEnabled?: boolean }).autoEnabled ? 1 : 0,
      sampling: (ev as { sampling?: number }).sampling ?? 1,
      filter: ((ev as { filter?: unknown }).filter ?? []) as unknown,
    };
    const rows = await this.db
      .insert(evaluators)
      .values(values)
      .onConflictDoUpdate({
        target: [evaluators.workspaceId, evaluators.name],
        set: {
          kind: values.kind,
          target: values.target,
          config: values.config,
          passLabel: values.passLabel,
          failLabel: values.failLabel,
          enabled: values.enabled,
          // #109: a post of an existing name is the whole definition again, so the
          // auto-eval fields are written too. An omitted one takes its schema default,
          // as it would on a first creation.
          autoEnabled: values.autoEnabled,
          sampling: values.sampling,
          filter: values.filter,
        },
      })
      .returning();
    return toEvaluatorRecord(rows[0]!);
  }

  async listEvaluators(
    workspaceId: string = DEFAULT_WORKSPACE_ID,
  ): Promise<EvaluatorRecord[]> {
    const rows = await this.db
      .select()
      .from(evaluators)
      .where(eq(evaluators.workspaceId, workspaceId));
    return rows.map(toEvaluatorRecord);
  }

  async getEvaluator(
    id: string,
    workspaceId: string = DEFAULT_WORKSPACE_ID,
  ): Promise<EvaluatorRecord | null> {
    if (!isUuid(id)) return null; // non-uuid path param → absent, not a 500 (22P02) — Rule 8
    const rows = await this.db
      .select()
      .from(evaluators)
      .where(and(eq(evaluators.id, id), eq(evaluators.workspaceId, workspaceId)))
      .limit(1);
    return rows[0] ? toEvaluatorRecord(rows[0]) : null;
  }

  async updateEvaluator(
    id: string,
    updates: Partial<Evaluator>,
    workspaceId: string = DEFAULT_WORKSPACE_ID,
  ): Promise<EvaluatorRecord | null> {
    // M82: a partial edit (rename / enable / config). Build the SET from provided fields only; a
    // (workspace_id, name) collision surfaces as a typed NameConflictError (route → 409, ADR-1).
    if (!isUuid(id)) return null; // non-uuid path param → absent (404), not a 500 (22P02) — Rule 8
    const set: Record<string, unknown> = {};
    if (updates.name !== undefined) set.name = updates.name;
    if (updates.target !== undefined) set.target = updates.target;
    if ("config" in updates && updates.config !== undefined) set.config = updates.config;
    if (updates.passLabel !== undefined) set.passLabel = updates.passLabel ?? null;
    if (updates.failLabel !== undefined) set.failLabel = updates.failLabel ?? null;
    if (updates.enabled !== undefined) set.enabled = updates.enabled ? 1 : 0;
    if ("kind" in updates && updates.kind !== undefined) set.kind = updates.kind;
    // M134 — without these three the auto-eval knobs were accepted and validated
    // by the handler, built an EMPTY set, hit the "nothing to change" return
    // below, and answered 200 with the OLD row. Enabling auto-evaluation on an
    // existing evaluator was therefore impossible through the API: delete and
    // recreate was the only path.
    const m134 = updates as {
      autoEnabled?: boolean;
      sampling?: number;
      filter?: unknown;
    };
    if (m134.autoEnabled !== undefined) set.autoEnabled = m134.autoEnabled ? 1 : 0;
    if (m134.sampling !== undefined) set.sampling = m134.sampling;
    if (m134.filter !== undefined) set.filter = m134.filter;
    if (Object.keys(set).length === 0) return this.getEvaluator(id, workspaceId); // nothing to change
    let rows: EvaluatorRow[];
    try {
      rows = await this.db
        .update(evaluators)
        .set(set)
        .where(and(eq(evaluators.id, id), eq(evaluators.workspaceId, workspaceId)))
        .returning();
    } catch (err) {
      if (isUniqueViolation(err)) throw new NameConflictError("an evaluator with that name already exists");
      throw err;
    }
    return rows[0] ? toEvaluatorRecord(rows[0]) : null;
  }

  async deleteEvaluator(
    id: string,
    workspaceId: string = DEFAULT_WORKSPACE_ID,
  ): Promise<void> {
    if (!isUuid(id)) return; // non-uuid path param → no-op (204 idempotent), not a 500 (22P02) — Rule 8
    // EC-4: cascade — drop the evaluator's monitors in the SAME transaction so no
    // orphan monitor survives (monitors have no DB FK, like every table here).
    await this.db.transaction(async (tx) => {
      await tx.execute(sql`
        DELETE FROM monitor_webhook_deliveries d
        USING monitors m
        WHERE d.monitor_id = m.id AND d.workspace_id = m.workspace_id
          AND m.evaluator_id = ${id} AND m.workspace_id = ${workspaceId}
      `);
      await tx
        .delete(monitors)
        .where(
          and(eq(monitors.evaluatorId, id), eq(monitors.workspaceId, workspaceId)),
        );
      // A calibration measured this evaluator and no other: it goes with it (#74).
      await tx
        .delete(evaluatorCalibrations)
        .where(
          and(eq(evaluatorCalibrations.evaluatorId, id), eq(evaluatorCalibrations.workspaceId, workspaceId)),
        );
      await tx
        .delete(evaluators)
        .where(
          and(eq(evaluators.id, id), eq(evaluators.workspaceId, workspaceId)),
        );
    });
  }

  async createMonitor(
    guard: Monitor,
    workspaceId: string = DEFAULT_WORKSPACE_ID,
  ): Promise<CreatedMonitorRecord> {
    // Create-or-update on the dedup key, like evaluators: posting the same monitor again
    // replaces its window, severity and webhook. A new webhook without a secret gets a
    // generated one; posting the same URL again without a secret keeps the secret it has.
    const webhookUrl = guard.webhookUrl ?? null;
    const webhookSecret = webhookUrl === null ? null : (guard.webhookSecret ?? generateWebhookSecret());
    const config = {
      enabled: guard.enabled ? 1 : 0,
      severity: guard.severity,
      windowSize: guard.windowSize ?? null,
      rateThreshold: guard.rateThreshold ?? null,
      webhookUrl,
      webhookSecret,
    };
    const rows = await this.db
      .insert(monitors)
      .values({
        workspaceId,
        evaluatorId: guard.evaluatorId,
        operator: guard.operator,
        threshold: guard.threshold ?? null,
        labelValue: guard.labelValue ?? null,
        filter: guard.filter ?? [],
        ...config,
        webhookArmedAt: webhookUrl === null ? null : sql`now()`,
      })
      .onConflictDoUpdate({
        target: [
          monitors.workspaceId,
          monitors.evaluatorId,
          monitors.operator,
          monitors.threshold,
          monitors.labelValue,
          monitors.filter,
        ],
        set: {
          ...config,
          webhookSecret: guard.webhookSecret !== undefined || webhookUrl === null
            ? webhookSecret
            : sql`CASE
                WHEN ${monitors.webhookUrl} IS NOT DISTINCT FROM excluded.webhook_url
                 AND ${monitors.webhookSecret} IS NOT NULL
                THEN ${monitors.webhookSecret} ELSE excluded.webhook_secret END`,
          // Verdicts written before the URL was set never notify, so a changed URL is armed
          // again from now. A changed window starts its breach state over.
          webhookArmedAt: sql`CASE
            WHEN excluded.webhook_url IS NULL THEN NULL
            WHEN ${monitors.webhookUrl} IS NOT DISTINCT FROM excluded.webhook_url THEN ${monitors.webhookArmedAt}
            ELSE now() END`,
          alertState: sql`CASE
            WHEN ${monitors.windowSize} IS NOT DISTINCT FROM excluded.window_size
             AND ${monitors.rateThreshold} IS NOT DISTINCT FROM excluded.rate_threshold
            THEN ${monitors.alertState} ELSE 'ok' END`,
        },
      })
      .returning();
    const row = rows[0]!;
    // Returned only when this call set it: a secret kept from before is never shown again.
    const setNow = webhookSecret !== null && row.webhookSecret === webhookSecret;
    return { ...toGuardRecord(row), ...(setNow ? { webhookSecret } : {}) };
  }

  async listMonitors(
    workspaceId: string = DEFAULT_WORKSPACE_ID,
  ): Promise<MonitorRecord[]> {
    const rows = await this.db
      .select()
      .from(monitors)
      .where(eq(monitors.workspaceId, workspaceId));
    return rows.map(toGuardRecord);
  }

  async deleteMonitor(
    id: string,
    workspaceId: string = DEFAULT_WORKSPACE_ID,
  ): Promise<void> {
    if (!isUuid(id)) return; // non-uuid path param → no-op (204 idempotent), not a 500 (22P02) — Rule 8
    await this.db.transaction(async (tx) => {
      // The pending deliveries go with the monitor, so nothing is sent for a monitor that is gone.
      await tx
        .delete(monitorWebhookDeliveries)
        .where(
          and(eq(monitorWebhookDeliveries.monitorId, id), eq(monitorWebhookDeliveries.workspaceId, workspaceId)),
        );
      await tx
        .delete(monitors)
        .where(and(eq(monitors.id, id), eq(monitors.workspaceId, workspaceId)));
    });
  }

  async listMonitorDeliveries(
    monitorId: string,
    workspaceId: string = DEFAULT_WORKSPACE_ID,
  ): Promise<MonitorDeliveryRecord[] | null> {
    if (!isUuid(monitorId)) return null;
    const found = await this.db
      .select({ id: monitors.id })
      .from(monitors)
      .where(and(eq(monitors.id, monitorId), eq(monitors.workspaceId, workspaceId)))
      .limit(1);
    if (found.length === 0) return null;
    const rows = await this.db
      .select()
      .from(monitorWebhookDeliveries)
      .where(
        and(
          eq(monitorWebhookDeliveries.monitorId, monitorId),
          eq(monitorWebhookDeliveries.workspaceId, workspaceId),
        ),
      )
      .orderBy(desc(monitorWebhookDeliveries.createdAt))
      .limit(DELIVERY_HISTORY_LIMIT);
    return rows.map(toDeliveryRecord);
  }

  async listWebhookHosts(workspaceId: string = DEFAULT_WORKSPACE_ID): Promise<WebhookHostRecord[]> {
    const rows = await this.db
      .select()
      .from(webhookHosts)
      .where(eq(webhookHosts.workspaceId, workspaceId))
      .orderBy(webhookHosts.host);
    return rows.map((r) => ({ host: r.host, createdAt: r.createdAt.toISOString() }));
  }

  async allowWebhookHost(
    host: string,
    limit: number,
    workspaceId: string = DEFAULT_WORKSPACE_ID,
  ): Promise<WebhookHostRecord | null> {
    // One statement: the host is inserted only while the workspace holds fewer than `limit`
    // others, and a host allowed before is read back as it was.
    const res = await this.db.execute(sql`
      WITH inserted AS (
        INSERT INTO ${webhookHosts} (workspace_id, host)
        SELECT ${workspaceId}, ${host}
         WHERE (SELECT count(*) FROM ${webhookHosts} WHERE workspace_id = ${workspaceId} AND host <> ${host}) < ${limit}
        ON CONFLICT (workspace_id, host) DO NOTHING
        RETURNING host, created_at
      )
      SELECT host, created_at FROM inserted
      UNION ALL
      SELECT host, created_at FROM ${webhookHosts} WHERE workspace_id = ${workspaceId} AND host = ${host}
      LIMIT 1`);
    const row = res.rows[0] as { host: string; created_at: Date | string } | undefined;
    if (row === undefined) return null;
    return { host: row.host, createdAt: new Date(row.created_at).toISOString() };
  }

  async removeWebhookHost(host: string, workspaceId: string = DEFAULT_WORKSPACE_ID): Promise<void> {
    await this.db
      .delete(webhookHosts)
      .where(and(eq(webhookHosts.workspaceId, workspaceId), eq(webhookHosts.host, host)));
  }

  async writeVerdict(
    workspaceId: string,
    span: { spanId: string; traceId: string },
    name: string,
    verdict: Verdict,
  ): Promise<void> {
    await this.db
      .insert(spanEvaluations)
      .values({
        workspaceId,
        spanId: span.spanId,
        traceId: span.traceId,
        name,
        score: verdict.score ?? null,
        label: verdict.label ?? null,
        explanation: verdict.explanation ?? null,
        promptHash: verdict.promptHash ?? null,
        costUsd: verdict.costUsd ?? null,
        judgeModel: verdict.judgeModel ?? null,
      })
      .onConflictDoUpdate({
        target: [
          spanEvaluations.workspaceId,
          spanEvaluations.spanId,
          spanEvaluations.name,
        ],
        set: {
          score: verdict.score ?? null,
          label: verdict.label ?? null,
          explanation: verdict.explanation ?? null,
          promptHash: verdict.promptHash ?? null,
          costUsd: verdict.costUsd ?? null,
          judgeModel: verdict.judgeModel ?? null,
          // A verdict written again is a new evaluation: rate monitors and webhooks read this.
          evaluatedAt: sql`now()`,
        },
      });
  }

  /**
   * M135 — the windowed breach summary the scheduled evaluator reads.
   *
   * Windowed on the TRACE's `updated_at`, not the verdict's, because
   * `span_evaluations` carries no timestamp — and because the window is
   * semantically about traces anyway, matching both the observability series
   * and how retention prunes.
   *
   * The breach predicate MIRRORS `listBreachingTraces` above and the canonical `evaluateGuard`;
   * all three must stay in lock-step. That is enforced, not merely asked for — see
   * `breach-predicate-lockstep.test.ts`.
   *
   * KNOWN, DELIBERATE ASYMMETRY vs `listBreachingTraces`: this method joins `traces` and that one
   * does not, so a verdict whose trace has no `traces` row (an M26 `eval.<name>.*` verdict arriving
   * before recompute, or a trace pruned by retention while its verdicts remain) counts in the
   * drill-down list but not in the windowed count. This is not a bug to fix: the window predicate
   * IS `traces.updated_at`, so a verdict with no trace has no timestamp and cannot be placed in any
   * window. Counting it would mean asserting it happened at a time we do not know. Recorded here so
   * the next reader does not "align" the two relations and silently start counting untimed rows.
   */
  async monitorBreachWindow(
    monitorId: string,
    windowSeconds: number,
    workspaceId: string = DEFAULT_WORKSPACE_ID,
  ): Promise<MonitorBreachWindow> {
    const absent = { breachCount: 0, evaluatedCount: 0, hasData: false, guardExists: false };
    // Mirrors listBreachingTraces: a non-uuid path param is absence, not a 500 (22P02).
    if (!isUuid(monitorId)) return absent;

    const rows = await this.db.execute(sql`
      SELECT
        count(DISTINCT t.trace_id) FILTER (
          WHERE CASE g.operator
            WHEN 'lt'  THEN se.score IS NOT NULL AND se.score <  g.threshold
            WHEN 'lte' THEN se.score IS NOT NULL AND se.score <= g.threshold
            WHEN 'gt'  THEN se.score IS NOT NULL AND se.score >  g.threshold
            WHEN 'gte' THEN se.score IS NOT NULL AND se.score >= g.threshold
            WHEN 'eq'  THEN se.score IS NOT NULL AND se.score =  g.threshold
            WHEN 'label_eq' THEN se.label IS NOT NULL AND se.label = g.label_value
            ELSE false
          END
        )::int AS breach_count,
        count(DISTINCT t.trace_id)::int AS evaluated_count,
        -- Existence needs its own aggregate. An aggregate query with no GROUP BY returns exactly
        -- one row even when the FROM matches nothing, so row-presence proves nothing — that is
        -- precisely how the first draft of this method reported a deleted guard as a healthy one.
        count(g.id)::int AS guard_rows
      FROM monitors g
      -- LEFT joins, deliberately: an INNER join makes a guard with no verdicts indistinguishable
      -- from a guard that does not exist, which is the whole distinction this method carries.
      LEFT JOIN evaluators e ON e.id = g.evaluator_id AND e.workspace_id = g.workspace_id
      -- The monitor's filter is part of the join, not the WHERE, for the same reason.
      LEFT JOIN span_evaluations se ON se.name = e.name AND se.workspace_id = g.workspace_id
        AND ${sql.raw(MONITOR_FILTER)}
      LEFT JOIN traces t ON t.trace_id = se.trace_id AND t.workspace_id = se.workspace_id
        AND t.updated_at >= now() - (${String(Math.max(0, Math.floor(windowSeconds)))} || ' seconds')::interval
      WHERE g.id = ${monitorId} AND g.workspace_id = ${workspaceId}
    `);

    const row = (rows.rows as { breach_count: number; evaluated_count: number; guard_rows: number }[])[0];
    if (row === undefined || Number(row.guard_rows) === 0) return absent;
    const evaluatedCount = Number(row.evaluated_count);
    return {
      guardExists: true,
      breachCount: Number(row.breach_count),
      evaluatedCount,
      // Absence is "nothing was evaluated", NOT "nothing breached".
      hasData: evaluatedCount > 0,
    };
  }

  /**
   * The `expected` of the newest dataset item in the workspace whose source is the trace (#77), in
   * `datasetId` only when it is given. An item without `expected`, or a `datasetId` that is not a
   * uuid, reads as none.
   */
  async expectedFor(workspaceId: string, traceId: string, datasetId?: string): Promise<unknown> {
    if (datasetId !== undefined && !isUuid(datasetId)) return undefined;
    const rows = await this.db
      .select({ expected: datasetItems.expected })
      .from(datasetItems)
      .where(
        and(
          eq(datasetItems.workspaceId, workspaceId),
          eq(datasetItems.traceId, traceId),
          sql`${datasetItems.expected} IS NOT NULL`,
          ...(datasetId !== undefined ? [eq(datasetItems.datasetId, datasetId)] : []),
        ),
      )
      .orderBy(desc(datasetItems.createdAt), desc(datasetItems.id))
      .limit(1);
    return rows[0]?.expected ?? undefined;
  }

  async listBreachingTraces(
    monitorId: string,
    workspaceId: string = DEFAULT_WORKSPACE_ID,
  ): Promise<string[]> {
    if (!isUuid(monitorId)) return []; // non-uuid path param → no breaches (empty), not a 500 (22P02) — Rule 8
    // Join guard → its evaluator → that evaluator's verdicts; a row breaches per the
    // guard's operator. Workspace-scoped on every table (M22). The breach predicate
    // is built from the controlled `operator` enum (no injection — bound params).
    // This CASE MIRRORS the canonical `evaluateGuard` (domain/evaluator.ts) — keep
    // them in lock-step (the operator-matrix integration test guards this side).
    // NOTE (EVAL-3): verdicts are matched by `name` within the workspace, so a guard
    // flags ALL same-named verdicts — both engine-computed AND any M26-ingested
    // `eval.<name>.*` rows of that name. This is intentional (a guard over "toxicity"
    // watches every toxicity verdict in the workspace), and is workspace-confined.
    const rows = await this.db.execute(sql`
      SELECT DISTINCT se.trace_id AS trace_id
      FROM monitors g
      JOIN evaluators e ON e.id = g.evaluator_id AND e.workspace_id = g.workspace_id
      JOIN span_evaluations se ON se.name = e.name AND se.workspace_id = g.workspace_id
      WHERE g.id = ${monitorId} AND g.workspace_id = ${workspaceId}
        AND ${sql.raw(MONITOR_FILTER)}
        AND (
          CASE g.operator
            WHEN 'lt'  THEN se.score IS NOT NULL AND se.score <  g.threshold
            WHEN 'lte' THEN se.score IS NOT NULL AND se.score <= g.threshold
            WHEN 'gt'  THEN se.score IS NOT NULL AND se.score >  g.threshold
            WHEN 'gte' THEN se.score IS NOT NULL AND se.score >= g.threshold
            WHEN 'eq'  THEN se.score IS NOT NULL AND se.score =  g.threshold
            WHEN 'label_eq' THEN se.label IS NOT NULL AND se.label = g.label_value
            ELSE false
          END
        )
    `);
    return (rows.rows as { trace_id: string }[]).map((r) => r.trace_id);
  }
}

/** Factory mirroring `createSpanRepository` — pins a pool + drizzle instance. */
export function createEvaluatorRepository(connectionString: string): {
  repo: DrizzleEvaluatorRepository;
  pool: pg.Pool;
} {
  // M94: same pool resilience config as the span pool (max + timeouts) + the non-fatal idle-error
  // handler (an unhandled pool `error` crashes the process on a DB outage).
  const pool = new pg.Pool({ connectionString, ...parsePoolConfig() });
  pool.on("error", (err) => {
    console.error(JSON.stringify({ level: "error", msg: "pg pool idle-client error (non-fatal)", error: err.message }));
  });
  return { repo: new DrizzleEvaluatorRepository(drizzle(pool)), pool };
}

/**
 * Build an evaluator repo on an EXISTING pool (shares the span repo's pool, so the
 * api package never needs a direct `drizzle-orm` import — it stays in core).
 */
export function evaluatorRepoFromPool(pool: pg.Pool): DrizzleEvaluatorRepository {
  return new DrizzleEvaluatorRepository(drizzle(pool));
}

/**
 * The statements of the monitor-alert daemon: which monitors have a webhook, what breached,
 * enqueueing a delivery once, and claiming and settling deliveries.
 *
 * The daemon spans every workspace, so it runs on a connection that row security does not
 * confine (a role that bypasses it, or `looptrace_worker` with the policies of migrations 0033
 *, 0042 and 0051), and every statement here still names the workspace of the row it touches.
 *
 * The per-trace breach predicate mirrors `evaluateMonitor` (domain/evaluation/evaluator.ts)
 * and the CASE of `DrizzleEvaluatorRepository.listBreachingTraces`, with the monitor's
 * operator, threshold and label passed as parameters. Both reads count only the verdicts of the
 * traces the monitor's filter selects (`traceSatisfiesFilterSql`, passed as a jsonb parameter).
 */
import type { Queryable } from "../../../domain/evaluation/eval-job-claim.js";
import { seesEveryWorkspace } from "../worker-policies.js";
import type { MonitorFilterClause, MonitorOperator } from "../../../domain/evaluation/evaluator.js";
import { traceSatisfiesFilterSql } from "./monitor-filter-sql.js";
import type { MonitorSeverity } from "../../../domain/evaluation/monitor-webhook.js";

/** A monitor with a webhook, as the daemon evaluates it. */
export interface ArmedMonitor {
  id: string;
  workspaceId: string;
  evaluatorId: string;
  evaluatorName: string;
  operator: MonitorOperator;
  threshold: number | null;
  labelValue: string | null;
  severity: MonitorSeverity;
  windowSize: number | null;
  rateThreshold: number | null;
  /** The traces whose verdicts count; empty for every trace. */
  filter: MonitorFilterClause[];
  armedAt: Date;
  alertState: "ok" | "breached";
}

/** `$n` placeholders for operator, threshold and label, starting at `first`. */
function breachCase(first: number): string {
  const op = `$${first}::text`;
  const threshold = `$${first + 1}::float8`;
  const label = `$${first + 2}::text`;
  return `CASE ${op}
    WHEN 'lt'  THEN se.score IS NOT NULL AND se.score <  ${threshold}
    WHEN 'lte' THEN se.score IS NOT NULL AND se.score <= ${threshold}
    WHEN 'gt'  THEN se.score IS NOT NULL AND se.score >  ${threshold}
    WHEN 'gte' THEN se.score IS NOT NULL AND se.score >= ${threshold}
    WHEN 'eq'  THEN se.score IS NOT NULL AND se.score =  ${threshold}
    WHEN 'label_eq' THEN se.label IS NOT NULL AND se.label = ${label}
    ELSE false
  END`;
}

const breachParams = (m: ArmedMonitor): unknown[] => [m.operator, m.threshold, m.labelValue];

/** Enabled monitors with a webhook, in every workspace, with the name their verdicts carry. */
export async function listArmedMonitors(q: Queryable): Promise<ArmedMonitor[]> {
  const res = await q.query(
    `SELECT m.id, m.workspace_id, m.evaluator_id, e.name AS evaluator_name, m.operator, m.threshold,
            m.label_value, m.severity, m.window_size, m.rate_threshold, m.filter, m.webhook_armed_at, m.alert_state
       FROM monitors m
       JOIN evaluators e ON e.id = m.evaluator_id AND e.workspace_id = m.workspace_id
      WHERE m.enabled = 1 AND m.webhook_url IS NOT NULL AND m.webhook_armed_at IS NOT NULL
      ORDER BY m.workspace_id, m.id`,
  );
  return res.rows.map((r) => ({
    id: String(r["id"]),
    workspaceId: String(r["workspace_id"]),
    evaluatorId: String(r["evaluator_id"]),
    evaluatorName: String(r["evaluator_name"]),
    operator: r["operator"] as MonitorOperator,
    threshold: r["threshold"] == null ? null : Number(r["threshold"]),
    labelValue: r["label_value"] == null ? null : String(r["label_value"]),
    severity: r["severity"] as MonitorSeverity,
    windowSize: r["window_size"] == null ? null : Number(r["window_size"]),
    rateThreshold: r["rate_threshold"] == null ? null : Number(r["rate_threshold"]),
    filter: (r["filter"] ?? []) as MonitorFilterClause[],
    armedAt: r["webhook_armed_at"] as Date,
    alertState: r["alert_state"] === "breached" ? "breached" : "ok",
  }));
}

/** A trace whose verdict breached a monitor of single traces, with that verdict. */
export interface BreachingTrace {
  traceId: string;
  score: number | null;
  label: string | null;
}

/**
 * Traces with a breaching verdict written since the monitor was armed that have no delivery
 * yet, oldest first.
 */
export async function newBreachingTraces(q: Queryable, m: ArmedMonitor, limit: number): Promise<BreachingTrace[]> {
  const res = await q.query(
    `SELECT se.trace_id,
            (array_agg(se.score ORDER BY se.evaluated_at DESC))[1] AS score,
            (array_agg(se.label ORDER BY se.evaluated_at DESC))[1] AS label
       FROM span_evaluations se
      WHERE se.workspace_id = $1 AND se.name = $2 AND se.evaluated_at >= $3
        AND ${breachCase(6)}
        AND ${traceSatisfiesFilterSql("$9::jsonb")}
        AND NOT EXISTS (
          SELECT 1 FROM monitor_webhook_deliveries d
           WHERE d.workspace_id = $1 AND d.monitor_id = $4 AND d.dedup_key = 'trace:' || se.trace_id
        )
      GROUP BY se.trace_id
      ORDER BY max(se.evaluated_at), se.trace_id
      LIMIT $5`,
    [m.workspaceId, m.evaluatorName, m.armedAt, m.id, limit, ...breachParams(m), JSON.stringify(m.filter)],
  );
  return res.rows.map((r) => ({
    traceId: String(r["trace_id"]),
    score: r["score"] == null ? null : Number(r["score"]),
    label: r["label"] == null ? null : String(r["label"]),
  }));
}

/** The last `windowSize` evaluated traces of a rate monitor: how many, how many breached, which. */
export interface RateWindowReading {
  evaluated: number;
  breaching: number;
  breachingTraceIds: string[];
}

/**
 * Reads the window. A trace is evaluated when it has a verdict with the monitor's name and the
 * monitor's filter selects it, placed
 * at its latest one, and breaches when any of its verdicts does.
 */
export async function readRateWindow(q: Queryable, m: ArmedMonitor): Promise<RateWindowReading> {
  const res = await q.query(
    `WITH last_traces AS (
       SELECT se.trace_id, bool_or(${breachCase(4)}) AS breached
         FROM span_evaluations se
        WHERE se.workspace_id = $1 AND se.name = $2
          AND ${traceSatisfiesFilterSql("$7::jsonb")}
        GROUP BY se.trace_id
        ORDER BY max(se.evaluated_at) DESC, se.trace_id DESC
        LIMIT $3
     )
     SELECT count(*)::int AS evaluated,
            (count(*) FILTER (WHERE breached))::int AS breaching,
            coalesce(array_agg(trace_id ORDER BY trace_id) FILTER (WHERE breached), '{}') AS trace_ids
       FROM last_traces`,
    [m.workspaceId, m.evaluatorName, m.windowSize ?? 0, ...breachParams(m), JSON.stringify(m.filter)],
  );
  const row = res.rows[0] ?? {};
  return {
    evaluated: Number(row["evaluated"] ?? 0),
    breaching: Number(row["breaching"] ?? 0),
    breachingTraceIds: ((row["trace_ids"] as string[] | undefined) ?? []).map(String),
  };
}

export const BREACH_EVENT = "monitor.breached";

/** Enqueues one delivery under `dedupKey`. Returns false when that breach was already enqueued. */
export async function enqueueDelivery(
  q: Queryable,
  m: Pick<ArmedMonitor, "id" | "workspaceId">,
  dedupKey: string,
  payload: unknown,
): Promise<boolean> {
  const res = await q.query(
    `INSERT INTO monitor_webhook_deliveries (workspace_id, monitor_id, event_type, dedup_key, payload)
     VALUES ($1, $2, $3, $4, $5::jsonb)
     ON CONFLICT (workspace_id, monitor_id, dedup_key) DO NOTHING`,
    [m.workspaceId, m.id, BREACH_EVENT, dedupKey, JSON.stringify(payload)],
  );
  return (res.rowCount ?? 0) > 0;
}

/**
 * Moves a rate monitor from `ok` to `breached` and enqueues its delivery in one statement, so a
 * breach is never recorded without its delivery. The delivery's dedup key is the monitor's
 * breach count. Returns false when the monitor was not in `ok` (another pass moved it first).
 */
export async function enterBreach(
  q: Queryable,
  m: Pick<ArmedMonitor, "id" | "workspaceId">,
  payload: unknown,
): Promise<boolean> {
  const res = await q.query(
    `WITH moved AS (
       UPDATE monitors SET alert_state = 'breached', alert_seq = alert_seq + 1
        WHERE id = $1 AND workspace_id = $2 AND alert_state = 'ok'
        RETURNING id, workspace_id, alert_seq
     )
     INSERT INTO monitor_webhook_deliveries (workspace_id, monitor_id, event_type, dedup_key, payload)
     SELECT workspace_id, id, $3, 'window:' || alert_seq, $4::jsonb FROM moved
     ON CONFLICT (workspace_id, monitor_id, dedup_key) DO NOTHING`,
    [m.id, m.workspaceId, BREACH_EVENT, JSON.stringify(payload)],
  );
  return (res.rowCount ?? 0) > 0;
}

/** Moves a rate monitor back to `ok` once its window no longer breaches. */
export async function leaveBreach(q: Queryable, m: Pick<ArmedMonitor, "id" | "workspaceId">): Promise<void> {
  await q.query(
    `UPDATE monitors SET alert_state = 'ok' WHERE id = $1 AND workspace_id = $2 AND alert_state = 'breached'`,
    [m.id, m.workspaceId],
  );
}

/** A delivery taken for sending, with where and how to sign it. */
export interface ClaimedDelivery {
  id: string;
  workspaceId: string;
  monitorId: string;
  payload: unknown;
  /** Tries so far, this one included. */
  attempts: number;
  webhookUrl: string | null;
  webhookSecret: string | null;
  /** The hosts the delivery's workspace allowed (#119), read with the claim. */
  workspaceHosts: string[];
}

/**
 * Takes up to `limit` due deliveries: pending ones whose time came, and ones a worker took
 * more than `staleMs` ago and never settled (it died mid-send). Rows another worker is taking
 * at the same moment are skipped, not waited for.
 */
export async function claimDueDeliveries(q: Queryable, limit: number, staleMs: number): Promise<ClaimedDelivery[]> {
  const res = await q.query(
    `WITH due AS (
       SELECT id FROM monitor_webhook_deliveries
        WHERE status IN ('pending', 'delivering')
          AND next_attempt_at <= now()
          AND (status = 'pending' OR claimed_at < now() - make_interval(secs => $2::float8 / 1000))
        ORDER BY next_attempt_at
        LIMIT $1
        FOR UPDATE SKIP LOCKED
     ), claimed AS (
       UPDATE monitor_webhook_deliveries d
          SET status = 'delivering', claimed_at = now(), attempts = d.attempts + 1
         FROM due WHERE d.id = due.id
       RETURNING d.id, d.workspace_id, d.monitor_id, d.payload, d.attempts
     )
     SELECT c.*, m.webhook_url, m.webhook_secret,
            ARRAY(SELECT h.host FROM webhook_hosts h WHERE h.workspace_id = c.workspace_id) AS workspace_hosts
       FROM claimed c
       LEFT JOIN monitors m ON m.id = c.monitor_id AND m.workspace_id = c.workspace_id`,
    [limit, staleMs],
  );
  return res.rows.map((r) => ({
    id: String(r["id"]),
    workspaceId: String(r["workspace_id"]),
    monitorId: String(r["monitor_id"]),
    payload: r["payload"],
    attempts: Number(r["attempts"]),
    webhookUrl: r["webhook_url"] == null ? null : String(r["webhook_url"]),
    webhookSecret: r["webhook_secret"] == null ? null : String(r["webhook_secret"]),
    workspaceHosts: ((r["workspace_hosts"] as unknown[] | null) ?? []).map(String),
  }));
}

export type DeliveryOutcome =
  | { kind: "delivered"; status: number }
  | { kind: "retry"; status: number | null; error: string | null; delayMs: number }
  | { kind: "failed"; status: number | null; error: string | null };

/** Records how a claimed delivery went. */
export async function settleDelivery(
  q: Queryable,
  d: Pick<ClaimedDelivery, "id" | "workspaceId">,
  outcome: DeliveryOutcome,
): Promise<void> {
  if (outcome.kind === "delivered") {
    await q.query(
      `UPDATE monitor_webhook_deliveries
          SET status = 'delivered', completed_at = now(), claimed_at = NULL,
              last_response_status = $3, last_error = NULL
        WHERE id = $1 AND workspace_id = $2`,
      [d.id, d.workspaceId, outcome.status],
    );
    return;
  }
  if (outcome.kind === "retry") {
    await q.query(
      `UPDATE monitor_webhook_deliveries
          SET status = 'pending', claimed_at = NULL,
              next_attempt_at = now() + make_interval(secs => $5::float8 / 1000),
              last_response_status = $3, last_error = $4
        WHERE id = $1 AND workspace_id = $2`,
      [d.id, d.workspaceId, outcome.status, outcome.error, outcome.delayMs],
    );
    return;
  }
  await q.query(
    `UPDATE monitor_webhook_deliveries
        SET status = 'failed', completed_at = now(), claimed_at = NULL,
            last_response_status = $3, last_error = $4
      WHERE id = $1 AND workspace_id = $2`,
    [d.id, d.workspaceId, outcome.status, outcome.error],
  );
}

/** Deletes settled deliveries older than `days`, so the history does not grow forever. */
export async function pruneSettledDeliveries(q: Queryable, days: number): Promise<number> {
  const res = await q.query(
    `DELETE FROM monitor_webhook_deliveries
      WHERE status IN ('delivered', 'failed') AND completed_at < now() - make_interval(days => $1::int)`,
    [days],
  );
  return res.rowCount ?? 0;
}

/**
 * Whether this connection sees the monitors, deliveries and webhook hosts of every workspace. On any other
 * connection the daemon would see nothing.
 */
export function alertsSeeEveryWorkspace(q: Queryable): Promise<boolean> {
  return seesEveryWorkspace(q, [
    "public.monitors",
    "public.monitor_webhook_deliveries",
    "public.webhook_hosts",
    "public.span_evaluations",
    "public.evaluators",
  ]);
}

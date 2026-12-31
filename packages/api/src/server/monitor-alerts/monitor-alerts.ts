/**
 * The monitor-alert daemon: finds breaches of monitors that have a webhook, enqueues one
 * delivery per breach, and sends due deliveries with retries.
 *
 * A pass has three steps, each safe to repeat and to run on several servers at once:
 *  1. evaluate: a monitor of single traces enqueues a delivery for each newly breaching
 *     trace (keyed by the trace); a rate monitor enqueues one when it moves from `ok` to
 *     `breached` (keyed by its breach count). The unique dedup key is what makes a breach
 *     delivered once, however many passes see it.
 *  2. deliver: due deliveries are claimed with `FOR UPDATE SKIP LOCKED`, sent, and settled.
 *     A 2xx is delivered; anything else, or no answer, is tried again after an exponential
 *     backoff, up to MAX_DELIVERY_ATTEMPTS, then recorded as failed.
 *  3. prune: settled deliveries older than DELIVERY_HISTORY_DAYS are deleted.
 *
 * It spans every workspace, so it runs on a connection row security does not confine; see
 * `monitor-alert-store.ts`. Logs carry ids, never a URL, a secret or a payload.
 */
import type { Queryable } from "@looptrace/core";
import {
  MAX_DELIVERY_ATTEMPTS,
  evaluateRateWindow,
  retryDelayMs,
  type WebhookTargetPolicy,
} from "@looptrace/core/evaluation";
import {
  BREACH_EVENT,
  claimDueDeliveries,
  enqueueDelivery,
  enterBreach,
  leaveBreach,
  listArmedMonitors,
  newBreachingTraces,
  pruneSettledDeliveries,
  readRateWindow,
  settleDelivery,
  type ArmedMonitor,
  type ClaimedDelivery,
  type DeliveryOutcome,
} from "@looptrace/core/infra";

import { resolveAll, sendWebhook, type WebhookPost, type WebhookSendResult } from "./webhook-sender.js";

export const DEFAULT_ALERT_INTERVAL_MS = 15_000;
/** A claim older than this was left by a worker that died mid-send, and is taken again. */
export const DELIVERY_STALE_CLAIM_MS = 120_000;
export const DELIVERY_BATCH_SIZE = 50;
export const DELIVERY_CONCURRENCY = 8;
/** Newly breaching traces one monitor of single traces enqueues per pass. */
export const TRACES_PER_PASS = 100;
/** Trace ids a payload names at most. */
export const PAYLOAD_TRACE_LIMIT = 100;
export const DELIVERY_HISTORY_DAYS = 30;

type Log = (entry: Record<string, unknown>) => void;

export interface MonitorAlertDeps {
  q: Queryable;
  policy: WebhookTargetPolicy;
  send: (
    target: { url: string; secret: string; workspaceHosts: readonly string[] },
    message: { id: string; body: string },
  ) => Promise<WebhookSendResult>;
  retryDelayMs: (attempt: number) => number;
  log: Log;
}

/** The daemon's dependencies on a pool, with the real sender and DNS. */
export function buildMonitorAlertDeps(
  pool: Queryable,
  opts: {
    allowlist: readonly string[];
    resolve?: (host: string) => Promise<string[]>;
    /** The network POST; the real one unless a test records the calls instead. */
    post?: WebhookPost;
    retryDelayMs?: (attempt: number) => number;
    timeoutMs?: number;
    log?: Log;
  },
): MonitorAlertDeps {
  const policy: WebhookTargetPolicy = { allowlist: opts.allowlist, resolve: opts.resolve ?? resolveAll };
  return {
    q: pool,
    policy,
    send: (target, message) =>
      sendWebhook(target, message, policy, {
        ...(opts.timeoutMs !== undefined ? { timeoutMs: opts.timeoutMs } : {}),
        ...(opts.post !== undefined ? { post: opts.post } : {}),
      }),
    retryDelayMs: opts.retryDelayMs ?? ((attempt) => retryDelayMs(attempt)),
    log: opts.log ?? ((e) => console.error(JSON.stringify(e))),
  };
}

function basePayload(m: ArmedMonitor) {
  return {
    monitorId: m.id,
    workspaceId: m.workspaceId,
    evaluatorId: m.evaluatorId,
    evaluatorName: m.evaluatorName,
    severity: m.severity,
    operator: m.operator,
    ...(m.threshold !== null ? { threshold: m.threshold } : {}),
    ...(m.labelValue !== null ? { labelValue: m.labelValue } : {}),
  };
}

/** Enqueues the deliveries one monitor's breaches call for. Returns how many it enqueued. */
async function evaluateMonitor(deps: MonitorAlertDeps, m: ArmedMonitor): Promise<number> {
  const timestamp = new Date().toISOString();
  if (m.windowSize === null || m.rateThreshold === null) {
    let enqueued = 0;
    for (const t of await newBreachingTraces(deps.q, m, TRACES_PER_PASS)) {
      const payload = {
        type: BREACH_EVENT,
        timestamp,
        data: {
          ...basePayload(m),
          mode: "trace",
          value: m.operator === "label_eq" ? t.label : t.score,
          traceIds: [t.traceId],
        },
      };
      if (await enqueueDelivery(deps.q, m, `trace:${t.traceId}`, payload)) enqueued += 1;
    }
    return enqueued;
  }

  const reading = await readRateWindow(deps.q, m);
  const { breached, rate } = evaluateRateWindow({
    evaluated: reading.evaluated,
    breaching: reading.breaching,
    windowSize: m.windowSize,
    rateThreshold: m.rateThreshold,
  });
  if (!breached) {
    if (m.alertState === "breached") await leaveBreach(deps.q, m);
    return 0;
  }
  if (m.alertState === "breached") return 0;
  const payload = {
    type: BREACH_EVENT,
    timestamp,
    data: {
      ...basePayload(m),
      mode: "window",
      value: rate,
      rateThreshold: m.rateThreshold,
      windowSize: m.windowSize,
      evaluatedCount: reading.evaluated,
      breachCount: reading.breaching,
      traceIds: reading.breachingTraceIds.slice(0, PAYLOAD_TRACE_LIMIT),
    },
  };
  return (await enterBreach(deps.q, m, payload)) ? 1 : 0;
}

function outcomeOf(deps: MonitorAlertDeps, d: ClaimedDelivery, result: WebhookSendResult): DeliveryOutcome {
  if (result.status !== null && result.status >= 200 && result.status < 300) {
    return { kind: "delivered", status: result.status };
  }
  const error = result.error ?? (result.status !== null ? `receiver answered ${result.status}` : null);
  if (d.attempts >= MAX_DELIVERY_ATTEMPTS) return { kind: "failed", status: result.status, error };
  return { kind: "retry", status: result.status, error, delayMs: deps.retryDelayMs(d.attempts) };
}

async function deliver(deps: MonitorAlertDeps, d: ClaimedDelivery): Promise<DeliveryOutcome["kind"]> {
  if (d.webhookUrl === null || d.webhookSecret === null) {
    // The monitor lost its webhook after the delivery was enqueued: nothing to send it to.
    await settleDelivery(deps.q, d, { kind: "failed", status: null, error: "monitor has no webhook" });
    return "failed";
  }
  const result = await deps.send(
    { url: d.webhookUrl, secret: d.webhookSecret, workspaceHosts: d.workspaceHosts },
    { id: d.id, body: JSON.stringify(d.payload) },
  );
  const outcome = outcomeOf(deps, d, result);
  await settleDelivery(deps.q, d, outcome);
  if (outcome.kind !== "delivered") {
    deps.log({
      level: outcome.kind === "failed" ? "error" : "warn",
      msg: outcome.kind === "failed" ? "monitor_webhook_failed" : "monitor_webhook_retry",
      deliveryId: d.id,
      monitorId: d.monitorId,
      attempts: d.attempts,
      status: result.status,
      error: outcome.error,
    });
  }
  return outcome.kind;
}

export interface MonitorAlertPassStats {
  enqueued: number;
  delivered: number;
  retried: number;
  failed: number;
  pruned: number;
}

/** One pass: evaluate every armed monitor, send what is due, prune old history. */
export async function runMonitorAlertPass(deps: MonitorAlertDeps): Promise<MonitorAlertPassStats> {
  const stats: MonitorAlertPassStats = { enqueued: 0, delivered: 0, retried: 0, failed: 0, pruned: 0 };

  for (const m of await listArmedMonitors(deps.q)) {
    try {
      stats.enqueued += await evaluateMonitor(deps, m);
    } catch (err) {
      // One monitor that cannot be read must not keep the others from notifying.
      deps.log({
        level: "error",
        msg: "monitor_alert_evaluation_failed",
        monitorId: m.id,
        error: err instanceof Error ? err.message : String(err),
      });
    }
  }

  const due = await claimDueDeliveries(deps.q, DELIVERY_BATCH_SIZE, DELIVERY_STALE_CLAIM_MS);
  for (let i = 0; i < due.length; i += DELIVERY_CONCURRENCY) {
    const kinds = await Promise.all(due.slice(i, i + DELIVERY_CONCURRENCY).map((d) => deliver(deps, d)));
    for (const kind of kinds) {
      if (kind === "delivered") stats.delivered += 1;
      else if (kind === "retry") stats.retried += 1;
      else stats.failed += 1;
    }
  }

  stats.pruned = await pruneSettledDeliveries(deps.q, DELIVERY_HISTORY_DAYS);
  return stats;
}

export interface MonitorAlertsHandle {
  stop: () => void;
}

/**
 * Runs a pass every `intervalMs`. A tick that comes while a pass is running is skipped, a
 * failed pass is logged and the next tick runs, and the timer never keeps the process alive.
 */
export function startMonitorAlerts(deps: MonitorAlertDeps, intervalMs = DEFAULT_ALERT_INTERVAL_MS): MonitorAlertsHandle {
  let running = false;
  const tick = async (): Promise<void> => {
    if (running) return;
    running = true;
    try {
      const stats = await runMonitorAlertPass(deps);
      if (stats.enqueued + stats.delivered + stats.retried + stats.failed > 0) {
        deps.log({ level: "info", msg: "monitor_alert_pass", ...stats });
      }
    } catch (err) {
      deps.log({
        level: "error",
        msg: "monitor_alert_pass_failed",
        error: err instanceof Error ? err.message : String(err),
      });
    } finally {
      running = false;
    }
  };
  const handle = setInterval(() => void tick(), intervalMs);
  handle.unref();
  return { stop: () => clearInterval(handle) };
}

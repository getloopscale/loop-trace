import { pathToFileURL } from "node:url";

import { serve } from "@hono/node-server";
import type { Hono } from "hono";
import {
  parseRetentionConfig,
  parseJudgeConfig,
  parseBackfillMax,
  parseEvalSweepHours,
  parseCopilotRpm,
  parseEvaluatorRpm,
  sessionVerdictStoreFromPool,
  parseIngestRpm,
  parseMaxIngestBytes,
  parseMaxDecompressedBytes,
  parseHttpRequestTimeoutMs,
  parseShutdownDrainMs,
  runSweep,
  RateLimiter,
  EvaluatorRunJobRegistry,
  EvaluatorJudges,
  EvaluatorDecisions,
  parseJudgeKeyPolicy,
  parseDecisionsServerConfig,
  parseJudgeEndpointPolicy,
  DEFAULT_WORKSPACE_ID,
  type EngineDeps,
} from "@looptrace/core";
import { createProviderClients } from "@looptrace/core/provider";
import {
  migrateLatest,
  evaluatorRepoFromPool,
  calibrationRepoFromPool,
  evaluationRepoFromPool,
  createPool,
  spanRepoFromPool,
  traceAttributeSelectionFromPool,
  tenantScopedPool,
  ensureSpanPartitions,
  assertRetentionSeesEveryWorkspace,
  ensureWorkerPolicies,
  alertsSeeEveryWorkspace,
  seesEveryWorkspace,
  type SpanPartitionGranularity,
} from "@looptrace/core/infra";
import { parseWebhookAllowlist, SyntheticCaseJobRegistry } from "@looptrace/core/evaluation";
import type pg from "pg";

import { createApp } from "./app.js";
import { installGracefulShutdown } from "./shutdown.js";
import { parseRequireCredentialEnv } from "./auth/middleware.js";
import { ApiKeyAuthVerifier } from "./auth/api-key-verifier.js";
import { runPrune } from "./retention-run.js";
import { startRetentionScheduler } from "./retention-scheduler.js";
import { makeEnqueueAutoEval, startAutoEval } from "./auto-eval-wiring.js";
import { PendingWork } from "./pending-work.js";
import { buildMonitorAlertDeps, startMonitorAlerts } from "./monitor-alerts/monitor-alerts.js";

const HOUR_MS = 3_600_000;
/** How often the server checks that the partitions of `spans` for the time ahead exist. */
const SPAN_PARTITION_CHECK_MS = HOUR_MS;

/**
 * Default CWD-relative location of the built web bundle. The server is launched
 * from the app root (Docker `WORKDIR /app`, CMD `node packages/api/dist/server/index.js`),
 * so this resolves to `/app/packages/web/dist`. `serveStatic` rejects absolute
 * roots (EC-1), so this MUST stay CWD-relative.
 */
const DEFAULT_WEB_DIST = "packages/web/dist";

/**
 * The connection retention prunes through: `LOOPTRACE_WORKER_PG_URI` when the deployment
 * sets it, else the server's own connection with no workspace scope, which is enough where
 * that role is a superuser or bypasses row level security.
 */
function openRetentionPool(rawPool: pg.Pool): pg.Pool {
  const workerUri = process.env["LOOPTRACE_WORKER_PG_URI"];
  return workerUri !== undefined && workerUri.trim() !== "" ? createPool(workerUri) : rawPool;
}

/**
 * Migrate-then-wire (D2): apply the committed migrations to the pool BEFORE the
 * app accepts traffic, then build the app serving the UI same-origin. Returns
 * the app + pool so the caller serves and (in tests) closes the pool. Rejects
 * loud on migration failure — a stack that cannot ingest must not come up.
 *
 * M23: when `LOOPTRACE_RETENTION_DAYS` is set, an opt-in retention sweep starts
 * (default OFF otherwise). `stop()` clears the sweep (a no-op when disabled) for
 * graceful shutdown + tests. The sweep timer is `unref()`'d so it never blocks exit.
 */
export async function bootstrap(
  uri: string,
  webDistDir: string = DEFAULT_WEB_DIST,
): Promise<{ app: Hono; pool: pg.Pool; stop: () => void; drain: () => Promise<void> }> {
  // Two views of one database, and the split is the security boundary.
  //
  // `rawPool` runs the work that has no tenant and must not pretend to have
  // one: schema migrations, and credential resolution — which is what
  // DISCOVERS the workspace, so scoping it would be circular.
  //
  // `pool` is the workspace-scoped view every repository receives: each
  // connection carries `app.workspace_id` from the request scope, which the
  // fail-closed policies of migration 0033 read. Repository code is unchanged.
  const rawPool = createPool(uri);
  await migrateLatest(rawPool);
  // The migrations give looptrace_worker its cross-workspace policies only when the role
  // already exists; a platform that creates it later gets them here (#18).
  const workerPolicies = await ensureWorkerPolicies(rawPool);
  if (workerPolicies.length > 0) {
    console.error(JSON.stringify({ level: "info", msg: "worker policies created", policies: workerPolicies }));
  }
  const retention = parseRetentionConfig(process.env);
  if (retention.warning) {
    console.error(JSON.stringify({ level: "warn", msg: retention.warning }));
  }
  // Retention removes stale traces of every workspace, so it cannot run on the
  // workspace-scoped pool, which refuses a query with no workspace (#8). Where row level
  // security confines the owner, as on the platform's PostgreSQL, it connects as
  // `looptrace_worker`, the role the cross-workspace policies of migration 0033 name
  // (#18). Checked here, before anything is scheduled: a deployment that turns retention
  // on and cannot prune fails to start.
  const retentionPool = retention.retentionDays != null ? openRetentionPool(rawPool) : undefined;
  if (retentionPool !== undefined) {
    try {
      await assertRetentionSeesEveryWorkspace(retentionPool);
    } catch (err) {
      if (retentionPool !== rawPool) await retentionPool.end();
      await rawPool.end();
      throw err;
    }
  }
  const pool = tenantScopedPool(rawPool);
  const repo = spanRepoFromPool(pool);
  // M22: in multi-tenant mode (LOOPTRACE_REQUIRE_CREDENTIAL) resolve a Principal from
  // the per-tenant `looptrace_api_keys` table; single-tenant dev collapses to `default`.
  const requireCredential = parseRequireCredentialEnv(
    process.env["LOOPTRACE_REQUIRE_CREDENTIAL"],
  );
  const bootstrapRaw = process.env["LOOPTRACE_PLATFORM_ADMIN_BOOTSTRAP"];
  const bootstrapToken =
    bootstrapRaw !== undefined && bootstrapRaw.trim().length > 0
      ? bootstrapRaw
      : undefined;
  const authOptions: Parameters<typeof createApp>[2] = {
    // Raw: the API-key lookup runs before any scope is bound.
    pool: rawPool,
    requireCredential,
    ...(requireCredential ? { verifier: new ApiKeyAuthVerifier(rawPool) } : {}),
    ...(bootstrapToken !== undefined ? { bootstrapToken } : {}),
  };
  // M36: wire the online-evaluators surface. The evaluator repo shares the pool;
  // the LLM-judge is enabled only when configured (else null → fail-closed per span).
  const evaluatorRepo = evaluatorRepoFromPool(pool);
  const judgeConfig = parseJudgeConfig(process.env);
  // M120 (D3): the fail-closed judge/chat/replay construction (unconfigured provider → null client →
  // route 503s) is centralized in one core factory (was repeated 3× verbatim here). M33: the copilot,
  // M55: span replay, and the judge all reuse the SAME provider config (D1). Each surface keeps its own
  // per-workspace rate limiter (the billable-abuse guard, D3).
  const { judge, chat, replay: replayClient } = createProviderClients(judgeConfig);
  // Every LOOPTRACE_JUDGE_KEY_<NAME> an evaluator names, for any kind, may be used only by the
  // workspaces in LOOPTRACE_JUDGE_KEY_<NAME>_WORKSPACES (#104). A bad list fails startup here.
  const judgeKeyPolicy = parseJudgeKeyPolicy(process.env);
  // #74 — an llm_judge evaluator may name its own endpoint, only one listed in
  // LOOPTRACE_JUDGE_ENDPOINT_ALLOWLIST (unset: none), with its key read from the
  // LOOPTRACE_JUDGE_KEY_<NAME> env var it names. A bad allowlist entry fails startup here.
  const judges = new EvaluatorJudges({
    policy: parseJudgeEndpointPolicy(process.env),
    keyPolicy: judgeKeyPolicy,
    ...(judgeConfig?.model != null ? { defaultModel: judgeConfig.model } : {}),
  });
  // A decisions evaluator asks OpenAI's Decisions API at LOOPTRACE_DECISIONS_BASE_URL (unset: off),
  // with the key held by the LOOPTRACE_JUDGE_KEY_<NAME> env var it names, which only the workspaces
  // in LOOPTRACE_JUDGE_KEY_<NAME>_WORKSPACES may use. A bad URL fails startup here.
  const decisionsServer = parseDecisionsServerConfig(process.env);
  const engine: EngineDeps = {
    evaluatorRepo,
    spanRepo: repo,
    judge,
    judges,
    ...(decisionsServer !== null ? { decisions: new EvaluatorDecisions({ baseUrl: decisionsServer.baseUrl, keyPolicy: judgeKeyPolicy }) } : {}),
    // #77: a metric evaluator reads its reference from the dataset items of the workspace.
    references: evaluatorRepo,
    // #123: the span attribute clauses of an evaluator filter, asked of the same pool.
    traceSelection: traceAttributeSelectionFromPool(pool),
    backfillMax: parseBackfillMax(process.env),
  };
  const copilotLimiter = new RateLimiter(parseCopilotRpm(process.env));
  const replayLimiter = new RateLimiter(parseCopilotRpm(process.env));
  // M64: the experiment-run route reuses the replay provider client + a dedicated limiter + the
  // evaluator repo. Rule evaluators score via the pure engine; llm_judge evaluators score the replayed
  // output via the SAME judge (D1) so a run shows a real quality A/B. null client → run fails closed (503).
  const experimentLimiter = new RateLimiter(parseCopilotRpm(process.env));
  // M118: the billable POST /v1/evaluators/:id/run fans out up to backfillMax=500 judge calls per
  // request — its own low-RPM per-workspace limiter (its own env knob, decoupled from copilot — UQ3).
  const evaluatorRunLimiter = new RateLimiter(parseEvaluatorRpm(process.env));
  // M133 — the async evaluator-run job registry (in-memory; a manual run registers a job, scores in
  // the background with bounded concurrency, and the client polls for progress). Single-process v1.
  const evaluatorRunJobs = new EvaluatorRunJobRegistry();
  // M93: OTLP ingest backpressure — a dedicated, higher-rpm per-workspace limiter (ingest is the
  // high-volume write path) so a runaway producer sheds with 429 before the pool exhausts.
  const ingestLimiter = new RateLimiter(parseIngestRpm(process.env));
  const enqueueAutoEval = makeEnqueueAutoEval(pool, (ws) =>
    evaluatorRepo.listEvaluators(ws),
  );
  // The ingest answers before its enqueue finishes (ADR D5), so the enqueues still running are
  // tracked: shutdown waits for them before it closes the pool, which would otherwise drop the
  // evaluation of a trace that was already accepted (#129).
  const pendingEnqueues = new PendingWork();
  const ingestDeps = {
    // M134 — auto-eval enqueue (ADR D5: not awaited by the response, counted on failure).
    enqueueAutoEval: (...args: Parameters<typeof enqueueAutoEval>) =>
      pendingEnqueues.track(enqueueAutoEval(...args)),
    limiter: ingestLimiter,
    maxBodyBytes: parseMaxIngestBytes(process.env),
    maxDecompressedBytes: parseMaxDecompressedBytes(process.env),
  };
  // M131 B4 — session-coherence run/read. Reuses the SAME judge (D1, null → route 503) + a dedicated
  // per-workspace billable limiter; the verdict store is the session_evaluations repo over the pool.
  const coherenceStore = sessionVerdictStoreFromPool(pool);
  const sessionCoherenceLimiter = new RateLimiter(parseEvaluatorRpm(process.env));
  const sessionCoherenceDeps = {
    judge,
    // the preview-bearing trace source (listTraces populates input/output previews; getSessionDetail
    // does not). Empty → null so the route 404s "no traces to judge".
    getTraces: async (ws: string, sid: string) => {
      const res = await repo.listTraces({ sessionId: sid }, ws);
      return res.traces.length > 0 ? res.traces : null;
    },
    getCached: coherenceStore.getCached,
    saveVerdict: coherenceStore.saveVerdict,
    ...(judgeConfig?.model != null ? { judgeModel: judgeConfig.model } : {}),
    limiter: sessionCoherenceLimiter,
  };
  const app = createApp(
    repo,
    webDistDir,
    authOptions,
    { repo: evaluatorRepo, engine, runJobs: evaluatorRunJobs, limiter: evaluatorRunLimiter, calibrations: calibrationRepoFromPool(pool), evaluations: evaluationRepoFromPool(pool) },
    { spanRepo: repo, chat, limiter: copilotLimiter },
    { spanRepo: repo, chat: replayClient, limiter: replayLimiter },
    { spanRepo: repo, evaluatorRepo, chat: replayClient, judge, judges, limiter: experimentLimiter },
    ingestDeps,
    // M94: readiness probe — a bounded `SELECT 1` (the pool's connectionTimeoutMillis bounds it);
    // it throwing → /ready 503 so the edge drains a DB-unreachable node.
    {
      version: process.env["LOOPTRACE_VERSION"] ?? "dev",
      // Stamped by the deploy: LOOPTRACE_GIT_SHA is what a human compares against the commit
      // they pushed. The gate itself uses the image's OCI label, which is stronger — but only
      // a machine reads that, and "what is live?" is a question humans ask too.
      gitSha: process.env["LOOPTRACE_GIT_SHA"] ?? "unknown",
      builtAt: process.env["LOOPTRACE_BUILD_TIME"] ?? "unknown",
      pingDb: async () => {
        await pool.query("SELECT 1");
      },
    },
    sessionCoherenceDeps,
    // #78 — synthetic cases from traces: the server's chat provider writes the variations (null: a job
    // fails with the reason), behind the evaluator-run rate (each job calls the model up to its count).
    { registry: new SyntheticCaseJobRegistry(), model: chat, limiter: new RateLimiter(parseEvaluatorRpm(process.env)) },
  );

  // M36: opt-in periodic evaluator sweep (default OFF, D5). v1 sweeps the `default`
  // workspace; per-workspace fan-out is a documented follow-on. Timer is unref'd.
  const evalSweepHours = parseEvalSweepHours(process.env);
  let evalSweepTimer: ReturnType<typeof setInterval> | undefined;
  if (evalSweepHours > 0) {
    evalSweepTimer = setInterval(() => {
      void runSweep(DEFAULT_WORKSPACE_ID, engine).catch((err: unknown) => {
        console.error(
          JSON.stringify({ level: "error", msg: "eval_sweep_failed", error: String(err) }),
        );
      });
    }, evalSweepHours * HOUR_MS);
    evalSweepTimer.unref();
  }

  // The daemons that span every workspace share one connection: retention's when it has one,
  // else LOOPTRACE_WORKER_PG_URI, else the raw one. Opened at most once, on first use.
  let workerPool: pg.Pool | undefined = retentionPool;
  const crossWorkspacePool = (): pg.Pool => (workerPool ??= openRetentionPool(rawPool));

  // M134 — automatic evaluation of new traces. Opt-in per deployment:
  // LOOPTRACE_AUTO_EVAL=1 starts the claim daemon. The ingest hook is wired
  // regardless (it is a no-op for a workspace with no auto evaluators), so
  // enabling the daemon later still finds the work that arrived meanwhile —
  // the queue is a table, not an in-memory buffer (ADR D1).
  //
  // The daemon runs outside any request, so the queue of every workspace is claimed on the
  // cross-workspace connection, the way retention prunes (#8), and each job then runs in its
  // own workspace's scope on the scoped pool (#84). A connection row security confines would
  // claim nothing, so the daemon is then not started and says why.
  let stopAutoEval = (): void => {};
  if (process.env["LOOPTRACE_AUTO_EVAL"] === "1") {
    const claimPool = crossWorkspacePool();
    if (await seesEveryWorkspace(claimPool, ["public.eval_jobs"])) {
      console.error(JSON.stringify({ level: "info", msg: "auto_eval enabled" }));
      stopAutoEval = startAutoEval(
        claimPool,
        engine,
        (id, ws) => evaluatorRepo.getEvaluator(id, ws),
      ).stop;
    } else {
      console.error(
        JSON.stringify({
          level: "error",
          msg:
            "auto_eval is off: row security confines this connection to one workspace. " +
            "Set LOOPTRACE_WORKER_PG_URI to a role that sees every workspace (looptrace_worker), " +
            "or unset LOOPTRACE_AUTO_EVAL to silence this.",
        }),
      );
    }
  }

  // Delivery of monitor breaches to webhooks: on unless LOOPTRACE_MONITOR_ALERTS=0, and a no-op
  // until a monitor names a webhook. It spans every workspace, so it runs on the same connection
  // as retention (LOOPTRACE_WORKER_PG_URI, else the raw one). A connection row security confines
  // would see no monitor at all, so the daemon is then not started and says why, instead of
  // passing in silence.
  let stopMonitorAlerts = (): void => {};
  if (process.env["LOOPTRACE_MONITOR_ALERTS"] !== "0") {
    const alertPool = crossWorkspacePool();
    if (await alertsSeeEveryWorkspace(alertPool)) {
      stopMonitorAlerts = startMonitorAlerts(
        buildMonitorAlertDeps(alertPool, {
          allowlist: parseWebhookAllowlist(process.env["LOOPTRACE_WEBHOOK_ALLOWED_HOSTS"]),
        }),
      ).stop;
    } else {
      console.error(
        JSON.stringify({
          level: "error",
          msg:
            "monitor webhooks are off: row security confines this connection to one workspace. " +
            "Set LOOPTRACE_WORKER_PG_URI to a role that sees every workspace (looptrace_worker), " +
            "or LOOPTRACE_MONITOR_ALERTS=0 to silence this.",
        }),
      );
    }
  }

  // `spans` is partitioned by ingestion time (migration 0035) and nothing in the database
  // creates the partitions ahead, so this process does: now, and every hour after. Weeks
  // when retention is configured, since retention drops whole partitions; months when it
  // is not. On the raw pool: partitions belong to no workspace. A failure is logged and
  // the server keeps serving, because `spans_default` takes the rows meanwhile and the
  // next run moves them.
  const partitionGranularity: SpanPartitionGranularity =
    retention.retentionDays != null ? "week" : "month";
  const ensurePartitions = async (): Promise<void> => {
    try {
      const created = await ensureSpanPartitions(rawPool, new Date(), partitionGranularity);
      if (created.length > 0) {
        console.error(
          JSON.stringify({ level: "info", msg: "span partitions created", partitions: created }),
        );
      }
    } catch (err) {
      console.error(
        JSON.stringify({
          level: "error",
          msg: "span partitions could not be created; spans go to spans_default until the next run",
          granularity: partitionGranularity,
          error: err instanceof Error ? err.message : String(err),
        }),
      );
    }
  };
  await ensurePartitions();
  const partitionTimer = setInterval(() => void ensurePartitions(), SPAN_PARTITION_CHECK_MS);
  partitionTimer.unref();

  let stop = (): void => {};
  if (retentionPool !== undefined) {
    const retentionRepo = spanRepoFromPool(retentionPool);
    console.error(
      JSON.stringify({
        level: "info",
        msg: "retention enabled",
        retentionDays: retention.retentionDays,
        sweepHours: retention.sweepHours,
      }),
    );
    const handle = startRetentionScheduler({
      intervalMs: retention.sweepHours * HOUR_MS,
      runOnce: async () => {
        const stats = await runPrune(retentionRepo, retention, new Date());
        if (stats) console.error(JSON.stringify({ level: "info", msg: "pruned", ...stats }));
      },
    });
    stop = (): void => {
      handle.stop();
      if (retentionPool !== rawPool) void retentionPool.end();
    };
  }
  // Compose retention stop with the eval-sweep timer clear + the M134 auto-eval
  // daemon (graceful shutdown/tests). A background loop with no shutdown path
  // keeps sweeping after the server is torn down — in tests that means an open
  // handle against a closed pool.
  const retentionStop = stop;
  stop = (): void => {
    retentionStop();
    clearInterval(partitionTimer);
    if (evalSweepTimer !== undefined) clearInterval(evalSweepTimer);
    stopAutoEval();
    stopMonitorAlerts();
    // A worker pool opened for the daemons is closed here; one shared with retention is closed by retention.
    if (workerPool !== undefined && workerPool !== rawPool && workerPool !== retentionPool) void workerPool.end();
  };
  return { app, pool, stop, drain: () => pendingEnqueues.settled() };
}

/**
 * Composition root: read config, migrate on boot, wire the UI-serving app, and
 * serve. Fails loud (structured log + non-zero exit, Rule 8) on missing config
 * or migration failure.
 */
export async function main(): Promise<void> {
  const uri = process.env["LOOPTRACE_PG_URI"];
  if (!uri) {
    console.error(
      JSON.stringify({ level: "error", msg: "LOOPTRACE_PG_URI is required" }),
    );
    process.exit(1);
    return;
  }

  const webDistDir = process.env["LOOPTRACE_WEB_DIST"] ?? DEFAULT_WEB_DIST;

  let app: Hono;
  let pool: pg.Pool;
  let stop: () => void;
  let drain: () => Promise<void>;
  try {
    console.error(JSON.stringify({ level: "info", msg: "migrating" }));
    ({ app, pool, stop, drain } = await bootstrap(uri, webDistDir));
  } catch (err) {
    console.error(
      JSON.stringify({
        level: "error",
        msg: "boot migration failed",
        error: err instanceof Error ? err.message : String(err),
      }),
    );
    process.exit(1);
    return;
  }

  const port = Number(process.env["LOOPTRACE_PORT"] ?? 4318);
  const server = serve({ fetch: app.fetch, port });
  // M94: a DB-blocked route 503s at this ceiling instead of hanging a socket (env-tunable). The
  // default `serve` yields an HTTP/1 `http.Server` which carries `requestTimeout` (Http2Server does
  // not, hence the guarded assignment).
  const requestTimeout = parseHttpRequestTimeoutMs(process.env);
  if ("requestTimeout" in server) {
    (server as { requestTimeout: number }).requestTimeout = requestTimeout;
  }
  // M94: on SIGTERM/SIGINT (rolling deploy) drain in-flight requests then close the pool.
  installGracefulShutdown({
    server,
    pool,
    stop,
    drain,
    drainMs: parseShutdownDrainMs(process.env),
  });
  console.error(JSON.stringify({ level: "info", msg: "listening", port }));
}

// Run only when executed as the entry point — importing this module (tests)
// must NOT trigger main().
const invokedAsEntry =
  process.argv[1] !== undefined &&
  import.meta.url === pathToFileURL(process.argv[1]).href;
if (invokedAsEntry) {
  void main();
}

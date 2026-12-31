/**
 * M36 — evaluator + guard CRUD/run handlers (the admin-keys.ts handler-module
 * pattern keeps app.ts lean, D1). Every handler reads the workspace from the
 * Principal (never the body, M22 invariant 3); per-verb scope is enforced by the
 * route guards in app.ts. Predicate is validated at the boundary (EC-1).
 */
import type { Context } from "hono";

import { z } from "zod";
import {
  MAX_WEBHOOK_HOSTS,
  checkWebhookHost,
  checkWebhookUrl,
  parseWebhookAllowlist,
  webhookHostBodySchema,
  webhookHostRecordSchema,
  webhookHostsListResponseSchema,
  type WebhookTargetPolicy,
} from "@looptrace/core/evaluation";
import {
  evaluatorSchema,
  monitorSchema,
  validatePredicate,
  NameConflictError,
  // M133 — async evaluator-run jobs (register + fire-and-forget background scoring, poll for status).
  EvaluatorRunJobRegistry,
  runEvaluatorRunJob,
  toRunJobView,
  type Evaluator,
  type EvaluatorRepository,
  type EngineDeps,
  type RateLimiter,
  type CalibrationRepository,
  type EvaluationRepository,
  type JudgeEndpoint,
  ABSTAIN_LABEL,
  JUDGE_KEY_NOT_ALLOWED,
  apiError,
  zodFieldErrors,
  validateFilter,
  // M118 (D4) — response schemas parsed at the boundary (server-side single source of truth).
  evaluatorRecordSchema,
  evaluatorsListResponseSchema,
  createdMonitorRecordSchema,
  monitorDeliveriesResponseSchema,
  monitorsListResponseSchema,
  evaluatorRunJobResponseSchema,
  monitorBreachWindowResponseSchema,
  monitorBreachesResponseSchema,
} from "@looptrace/core";

import { getPrincipal } from "../auth/middleware.js";
import { resolveAll } from "../monitor-alerts/webhook-sender.js";
import { evaluatorRunRateLimited, evaluatorRunsStarted, evaluatorsCreated, monitorsCreated } from "../metrics.js";

/**
 * M82 — a partial evaluator edit. `name` follows the same rule as create; `kind`+`config`, when present,
 * must satisfy the create discriminated union (never a half-typed config). A bare `{name}` renames.
 */
export const evaluatorUpdateSchema = z
  .object({
    name: z.string().regex(/^[a-z0-9_-]{1,64}$/, "name must match ^[a-z0-9_-]{1,64}$").optional(),
    target: z.string().optional(),
    // An abstention is its own verdict, never a pass or a fail label (#74). ABSTAIN_LABEL is read
    // inside the refinement only, so loading this module touches nothing of @looptrace/core.
    passLabel: z.string().refine((l) => l !== ABSTAIN_LABEL, { message: "abstain is reserved for a judge that abstains" }).optional(),
    failLabel: z.string().refine((l) => l !== ABSTAIN_LABEL, { message: "abstain is reserved for a judge that abstains" }).optional(),
    enabled: z.boolean().optional(),
    // M134 — auto-evaluation knobs are editable without re-sending kind+config.
    autoEnabled: z.boolean().optional(),
    sampling: z.number().min(0).max(1).optional(),
    filter: z.array(z.unknown()).optional(),
    // Spelled out, not EVALUATOR_KINDS, for the same reason as ABSTAIN_LABEL above.
    kind: z.enum(["rule", "llm_judge", "metric", "decisions"]).optional(),
    config: z.record(z.string(), z.unknown()).optional(),
  })
  .strict();

/**
 * The body of `POST /v1/evaluators/:id/run`, documented for `/openapi.json`. The handler checks the same two
 * fields by hand (its errors are `INVALID_RUN_OPTS`); the body is optional, and a body that is not JSON runs
 * with neither.
 */
export const evaluatorRunRequestSchema = z
  .object({
    traceIds: z.array(z.string()).optional().describe("Only the spans of these traces; every span the evaluator targets when absent."),
    limit: z.number().int().positive().optional().describe("At most this many spans."),
  })
  .describe("What to score; send no body to score with the defaults.");

/** Deps the evaluator routes need (wired by the composition root). */
export interface EvaluatorApiDeps {
  repo: EvaluatorRepository;
  engine: EngineDeps;
  /** M133 — the async evaluator-run job registry (POST /run registers a job; GET polls it). */
  runJobs: EvaluatorRunJobRegistry;
  /** M118 — per-workspace billable-abuse guard for `POST /v1/evaluators/:id/run` (429). Optional so a
   *  test app without it keeps the pre-M118 behavior (unbounded); the composition root always wires it. */
  limiter?: RateLimiter;
  /** Injected clock (ms) for the run limiter — defaults to Date.now (deterministic tests). */
  now?: () => number;
  /**
   * Where a monitor's webhook may point. Defaults to the system DNS and the hosts named by
   * `LOOPTRACE_WEBHOOK_ALLOWED_HOSTS`.
   */
  webhookTargets?: WebhookTargetPolicy;
  /** Stored calibration runs (#74). Absent: the calibration routes answer 503. */
  calibrations?: CalibrationRepository;
  /** The verdicts an evaluator recorded (#105). Absent: the evaluations route answers 503. */
  evaluations?: EvaluationRepository;
}

/** The webhook policy of the process: the system DNS and `LOOPTRACE_WEBHOOK_ALLOWED_HOSTS`. */
export function webhookTargetsFromEnv(env: NodeJS.ProcessEnv = process.env): WebhookTargetPolicy {
  return { allowlist: parseWebhookAllowlist(env["LOOPTRACE_WEBHOOK_ALLOWED_HOSTS"]), resolve: resolveAll };
}

/**
 * Why an llm_judge or metric config's own endpoint may not be saved, with its error code, or null.
 * Without per-evaluator judges wired, no endpoint may be saved: it would be refused on every run
 * anyway. A key the workspace may not use would spend another tenant's key (#104).
 */
function endpointRefusal(config: unknown, workspaceId: string, deps: EvaluatorApiDeps): { code: string; message: string } | null {
  const endpoint = (config as { endpoint?: JudgeEndpoint } | undefined)?.endpoint;
  if (endpoint === undefined) return null;
  const judges = deps.engine.judges;
  if (judges === undefined) return { code: "JUDGE_ENDPOINT_NOT_ALLOWED", message: "per-evaluator judge endpoints are not enabled on this server" };
  const url = judges.refusal(endpoint);
  if (url !== null) return { code: "JUDGE_ENDPOINT_NOT_ALLOWED", message: url };
  const key = judges.keyRefusal(endpoint, workspaceId);
  return key !== null ? { code: JUDGE_KEY_NOT_ALLOWED, message: key } : null;
}

/**
 * Why a decisions evaluator may not be saved, with its error code, or null. Without the API it would
 * fail on every run; with a key the workspace may not use, it would spend another tenant's key.
 */
function decisionsRefusal(config: unknown, workspaceId: string, deps: EvaluatorApiDeps): { code: string; message: string } | null {
  const decisions = deps.engine.decisions;
  if (decisions === undefined) return { code: "DECISIONS_NOT_ENABLED", message: "decisions evaluators are not enabled on this server" };
  const refused = decisions.refusal((config as { apiKeyEnv: string }).apiKeyEnv, workspaceId);
  return refused !== null ? { code: JUDGE_KEY_NOT_ALLOWED, message: refused } : null;
}

async function readJson(c: Context): Promise<unknown | null> {
  try {
    return await c.req.json();
  } catch {
    return null;
  }
}

export async function createEvaluatorHandler(c: Context, deps: EvaluatorApiDeps): Promise<Response> {
  const body = await readJson(c);
  if (body === null) return c.json(apiError("INVALID_BODY", "invalid json body"), 400);
  const parsed = evaluatorSchema.safeParse(body);
  if (!parsed.success) {
    return c.json(apiError("INVALID_EVALUATOR", "invalid evaluator", zodFieldErrors(parsed.error)), 400);
  }
  const ev = parsed.data;
  // M134 EC-7: a filter naming a column the evaluator path cannot evaluate must be
  // rejected HERE. Validating only at run time turns one typo into a job that fails
  // on every claim and is reclaimed forever.
  const filterReason = validateFilter((ev as { filter?: unknown }).filter);
  if (filterReason !== null) {
    return c.json(apiError("INVALID_FILTER", filterReason), 400);
  }
  // EC-1: a non-empty rule predicate that parses to zero clauses would match every
  // span (silent pass-all). Reject at the boundary.
  if (ev.kind === "rule") {
    const reason = validatePredicate(ev.config.predicate);
    if (reason !== null) {
      return c.json(apiError("INVALID_PREDICATE", reason), 400);
    }
  }
  if (ev.kind === "llm_judge" || ev.kind === "metric") {
    const refused = endpointRefusal(ev.config, getPrincipal(c).workspaceId, deps);
    if (refused !== null) return c.json(apiError(refused.code, refused.message), 400);
  }
  if (ev.kind === "decisions") {
    const refused = decisionsRefusal(ev.config, getPrincipal(c).workspaceId, deps);
    if (refused !== null) return c.json(apiError(refused.code, refused.message), 400);
  }
  const rec = await deps.repo.createEvaluator(ev, getPrincipal(c).workspaceId);
  evaluatorsCreated.add(1); // observable: evaluator-definition curation volume (pillar c)
  return c.json(evaluatorRecordSchema.parse(rec), 200);
}

export async function listEvaluatorsHandler(c: Context, deps: EvaluatorApiDeps): Promise<Response> {
  const evaluators = await deps.repo.listEvaluators(getPrincipal(c).workspaceId);
  return c.json(evaluatorsListResponseSchema.parse({ evaluators }), 200);
}

export async function getEvaluatorHandler(c: Context, deps: EvaluatorApiDeps): Promise<Response> {
  const rec = await deps.repo.getEvaluator(c.req.param("id") ?? "", getPrincipal(c).workspaceId);
  return rec ? c.json(evaluatorRecordSchema.parse(rec), 200) : c.json(apiError("EVALUATOR_NOT_FOUND", "not found"), 404);
}

export async function updateEvaluatorHandler(c: Context, deps: EvaluatorApiDeps): Promise<Response> {
  const body = await readJson(c);
  if (body === null) return c.json(apiError("INVALID_BODY", "invalid json body"), 400);
  const parsed = evaluatorUpdateSchema.safeParse(body);
  if (!parsed.success) {
    return c.json(apiError("INVALID_EVALUATOR", "invalid evaluator", zodFieldErrors(parsed.error)), 400);
  }
  const updates = parsed.data;
  // M134 EC-7 — same gate on the edit path; a PATCH must not be able to store what
  // create rejects.
  const updFilterReason = validateFilter((updates as { filter?: unknown }).filter);
  if (updFilterReason !== null) {
    return c.json(apiError("INVALID_FILTER", updFilterReason), 400);
  }
  // If the caller changes kind/config, validate the pair against the create union (never store a
  // half-typed config). A rename (`{name}`) skips this.
  if (updates.kind !== undefined || updates.config !== undefined) {
    if (updates.kind === undefined || updates.config === undefined) {
      return c.json(apiError("INVALID_EVALUATOR", "kind and config must be provided together"), 400);
    }
    const full = evaluatorSchema.safeParse({ name: updates.name ?? "placeholder_name", kind: updates.kind, config: updates.config });
    if (!full.success) {
      return c.json(apiError("INVALID_EVALUATOR", "invalid evaluator", zodFieldErrors(full.error)), 400);
    }
    if (updates.kind === "rule") {
      const reason = validatePredicate((updates.config as { predicate: string }).predicate);
      if (reason !== null) return c.json(apiError("INVALID_PREDICATE", reason), 400);
    }
    if (updates.kind === "llm_judge" || updates.kind === "metric") {
      const refused = endpointRefusal(updates.config, getPrincipal(c).workspaceId, deps);
      if (refused !== null) return c.json(apiError(refused.code, refused.message), 400);
    }
    if (updates.kind === "decisions") {
      const refused = decisionsRefusal(full.data.config, getPrincipal(c).workspaceId, deps);
      if (refused !== null) return c.json(apiError(refused.code, refused.message), 400);
    }
    // Store the config as the schema reads it: a metric's version is filled in there (#77).
    updates.config = full.data.config as Record<string, unknown>;
  }
  try {
    const rec = await deps.repo.updateEvaluator(c.req.param("id") ?? "", updates as Partial<Evaluator>, getPrincipal(c).workspaceId);
    return rec ? c.json(evaluatorRecordSchema.parse(rec), 200) : c.json(apiError("EVALUATOR_NOT_FOUND", "not found"), 404);
  } catch (err) {
    if (err instanceof NameConflictError) return c.json(apiError("NAME_CONFLICT", err.message), 409);
    throw err;
  }
}

export async function deleteEvaluatorHandler(c: Context, deps: EvaluatorApiDeps): Promise<Response> {
  await deps.repo.deleteEvaluator(c.req.param("id") ?? "", getPrincipal(c).workspaceId);
  return c.body(null, 204);
}

export async function runEvaluatorHandler(c: Context, deps: EvaluatorApiDeps): Promise<Response> {
  const ws = getPrincipal(c).workspaceId;
  // M118 — rate-limit FIRST (before any billable fan-out of up to backfillMax=500 judge calls). Per
  // workspace (isolation), refusal → 429 + Retry-After, mirroring the replay/copilot billable guards.
  if (deps.limiter) {
    const nowMs = (deps.now ?? Date.now)();
    if (!deps.limiter.tryAcquire(ws, nowMs)) {
      evaluatorRunRateLimited.add(1); // observable: an abuse/spike is visible at runtime (pillar c)
      c.header("Retry-After", String(deps.limiter.retryAfterSeconds(ws, nowMs)));
      return c.json(apiError("RATE_LIMITED", "evaluator-run rate limit exceeded"), 429);
    }
  }
  const ev = await deps.repo.getEvaluator(c.req.param("id") ?? "", ws);
  if (ev === null) {
    return c.json(apiError("EVALUATOR_NOT_FOUND", "not found"), 404);
  }
  // Validate the run body at the boundary (EVAL-2): garbage traceIds / a negative or
  // non-integer limit are rejected rather than reaching the engine untrusted.
  const raw = (await readJson(c)) as Record<string, unknown> | null;
  const opts: { traceIds?: string[]; limit?: number } = {};
  if (raw && raw["traceIds"] !== undefined) {
    if (!Array.isArray(raw["traceIds"]) || raw["traceIds"].some((t) => typeof t !== "string")) {
      return c.json(apiError("INVALID_RUN_OPTS", "traceIds must be string[]"), 400);
    }
    opts.traceIds = raw["traceIds"] as string[];
  }
  if (raw && raw["limit"] !== undefined) {
    const lim = raw["limit"];
    if (typeof lim !== "number" || !Number.isInteger(lim) || lim <= 0) {
      return c.json(apiError("INVALID_RUN_OPTS", "limit must be a positive integer"), 400);
    }
    opts.limit = lim;
  }
  evaluatorRunsStarted.add(1); // observable: billable evaluator-run volume (pillar c)
  // M133 — async: register a job, kick off the bounded-concurrency scoring in the background, and
  // return 202 immediately. The old synchronous fan-out held the request until every span was judged,
  // which exceeded the edge timeout for an llm_judge run (502, no verdict written). The client polls
  // GET /v1/evaluator-run-jobs/:id for progress. Fire-and-forget: runEvaluatorRunJob never throws
  // (it records a scoring failure on the job as status=failed).
  const job = deps.runJobs.create(ws, ev.id, ev.name);
  // Snapshot the queued view BEFORE kicking off the runner: `runEvaluatorRunJob` runs synchronously up
  // to its first await (flipping the shared job to `running`), so serializing after would leak that.
  const queued = evaluatorRunJobResponseSchema.parse(toRunJobView(job));
  void runEvaluatorRunJob(deps.runJobs, job.id, ev, opts, ws, deps.engine);
  return c.json(queued, 202);
}

/** M133 — poll an async evaluator-run job's status/progress (workspace-scoped; foreign id → 404). */
export async function getEvaluatorRunJobHandler(c: Context, deps: EvaluatorApiDeps): Promise<Response> {
  const ws = getPrincipal(c).workspaceId;
  const job = deps.runJobs.get(ws, c.req.param("id") ?? "");
  if (job === null) {
    return c.json(apiError("RUN_JOB_NOT_FOUND", "not found"), 404);
  }
  return c.json(evaluatorRunJobResponseSchema.parse(toRunJobView(job)), 200);
}

export async function createMonitorHandler(c: Context, deps: EvaluatorApiDeps): Promise<Response> {
  const body = await readJson(c);
  if (body === null) return c.json(apiError("INVALID_BODY", "invalid json body"), 400);
  const parsed = monitorSchema.safeParse(body);
  if (!parsed.success) {
    return c.json(apiError("INVALID_GUARD", "invalid guard", zodFieldErrors(parsed.error)), 400);
  }
  const ws = getPrincipal(c).workspaceId;
  // EVAL-5: reject a guard pointing at a non-existent (or cross-workspace) evaluator
  // loudly (404) instead of storing an inert guard.
  const target = await deps.repo.getEvaluator(parsed.data.evaluatorId, ws);
  if (target === null) {
    return c.json(apiError("EVALUATOR_NOT_FOUND", "guard.evaluatorId not found in workspace"), 404);
  }
  // A webhook reaches only a host the workspace allowed (or the operator's allowlist names), and
  // never a private, loopback, link-local or metadata address unless the operator named it.
  // Checked again before every send.
  if (parsed.data.webhookUrl !== undefined) {
    const workspaceHosts = (await deps.repo.listWebhookHosts(ws)).map((h) => h.host);
    const check = await checkWebhookUrl(
      parsed.data.webhookUrl,
      deps.webhookTargets ?? webhookTargetsFromEnv(),
      workspaceHosts,
    );
    if (!check.ok) {
      return c.json(
        apiError("INVALID_WEBHOOK_URL", check.reason, [{ field: "webhookUrl", issue: check.reason }]),
        400,
      );
    }
  }
  const rec = await deps.repo.createMonitor(parsed.data, ws);
  monitorsCreated.add(1); // observable: guard-definition curation volume (pillar c)
  return c.json(createdMonitorRecordSchema.parse(rec), 200);
}

/** The hosts the workspace's monitor webhooks may reach (#119), by name. */
export async function listWebhookHostsHandler(c: Context, deps: EvaluatorApiDeps): Promise<Response> {
  const hosts = await deps.repo.listWebhookHosts(getPrincipal(c).workspaceId);
  return c.json(webhookHostsListResponseSchema.parse({ hosts }), 200);
}

/**
 * Allows a host for the workspace's monitor webhooks. Only a public host: an address that is or
 * whose name resolves to a private, loopback, link-local or metadata address is refused, whatever
 * the operator's allowlist names. Allowing a host twice answers with it as it was.
 */
export async function allowWebhookHostHandler(c: Context, deps: EvaluatorApiDeps): Promise<Response> {
  const body = await readJson(c);
  if (body === null) return c.json(apiError("INVALID_BODY", "invalid json body"), 400);
  const parsed = webhookHostBodySchema.safeParse(body);
  if (!parsed.success) {
    return c.json(apiError("INVALID_BODY", "invalid webhook host", zodFieldErrors(parsed.error)), 400);
  }
  const check = await checkWebhookHost(parsed.data.host, (deps.webhookTargets ?? webhookTargetsFromEnv()).resolve);
  if (!check.ok) {
    return c.json(apiError("INVALID_WEBHOOK_HOST", check.reason, [{ field: "host", issue: check.reason }]), 400);
  }
  const record = await deps.repo.allowWebhookHost(check.host, MAX_WEBHOOK_HOSTS, getPrincipal(c).workspaceId);
  if (record === null) {
    return c.json(
      apiError("WEBHOOK_HOSTS_LIMIT", `a workspace may allow at most ${MAX_WEBHOOK_HOSTS} webhook hosts`),
      409,
    );
  }
  return c.json(webhookHostRecordSchema.parse(record), 200);
}

/** Removes a host from the workspace's webhook hosts; a host that is not there is a no-op (204). */
export async function removeWebhookHostHandler(c: Context, deps: EvaluatorApiDeps): Promise<Response> {
  const host = (c.req.param("host") ?? "").trim().toLowerCase().replace(/^\[(.*)\]$/, "$1");
  await deps.repo.removeWebhookHost(host, getPrincipal(c).workspaceId);
  return c.body(null, 204);
}

/** A monitor's webhook deliveries, newest first. A monitor of another workspace is a 404. */
export async function monitorDeliveriesHandler(c: Context, deps: EvaluatorApiDeps): Promise<Response> {
  const deliveries = await deps.repo.listMonitorDeliveries(c.req.param("id") ?? "", getPrincipal(c).workspaceId);
  if (deliveries === null) return c.json(apiError("MONITOR_NOT_FOUND", "not found"), 404);
  return c.json(monitorDeliveriesResponseSchema.parse({ deliveries }), 200);
}

export async function listMonitorsHandler(c: Context, deps: EvaluatorApiDeps): Promise<Response> {
  const monitors = await deps.repo.listMonitors(getPrincipal(c).workspaceId);
  // Both keys, same array — see monitorsListResponseSchema. `guards` is deprecated.
  return c.json(monitorsListResponseSchema.parse({ monitors, guards: monitors }), 200);
}

export async function deleteMonitorHandler(c: Context, deps: EvaluatorApiDeps): Promise<Response> {
  await deps.repo.deleteMonitor(c.req.param("id") ?? "", getPrincipal(c).workspaceId);
  return c.body(null, 204);
}

/**
 * M135 T3.0 — the windowed breach summary loopzero-cloud's alert evaluator reads.
 *
 * `window` is VALIDATED, never defaulted on garbage: silently coercing an unparseable window into
 * a default would read a different span of time than the caller asked for. That is the same class
 * of silent coercion as loopzero-cloud#247 one layer up — the caller believes it asked a question it
 * did not ask.
 */
export async function monitorBreachWindowHandler(c: Context, deps: EvaluatorApiDeps): Promise<Response> {
  const raw = c.req.query("window") ?? "";
  const windowSeconds = Number(raw);
  if (raw.trim() === "" || !Number.isInteger(windowSeconds) || windowSeconds <= 0) {
    return c.json(apiError("INVALID_WINDOW", "window must be a positive integer number of seconds"), 400);
  }
  const summary = await deps.repo.monitorBreachWindow(
    c.req.param("id") ?? "",
    windowSeconds,
    getPrincipal(c).workspaceId,
  );
  // M136: `monitorExists` is canonical; `guardExists` is the deprecated twin kept for one release.
  // loopzero-cloud shipped a consumer of `guardExists` in v0.61.0 — dropping it here would break that
  // consumer through the compatibility alias itself, which is the one thing an alias must not do.
  return c.json(
    monitorBreachWindowResponseSchema.parse({ ...summary, monitorExists: summary.guardExists, windowSeconds }),
    200,
  );
}

export async function monitorBreachesHandler(c: Context, deps: EvaluatorApiDeps): Promise<Response> {
  const traceIds = await deps.repo.listBreachingTraces(
    c.req.param("id") ?? "",
    getPrincipal(c).workspaceId,
  );
  return c.json(monitorBreachesResponseSchema.parse({ traceIds }), 200);
}

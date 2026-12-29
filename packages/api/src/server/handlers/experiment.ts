/**
 * M64 — experiment-run handler. Runs a regression dataset × a variant (model/prompt override) through
 * the reused M33 provider path (`ReplayClient`), scoring each row with the enabled rule evaluators
 * (the pure `runExperiment` engine), and persists the run. Reads the workspace from the Principal
 * (never the body); `observability:write` is enforced at the route (the CWE-441 second half). Fail-
 * closed (`error-handling.md`): no provider → 503; rate-limited → 429; invalid body → 400; the dataset
 * absent/foreign → 404 (no billable call). A per-item provider error is recorded by the engine (never a
 * fabricated output) → the run persists as `partial`.
 *
 * An external run (`mode: "external"`, #73) calls no provider: it is created `running` for the dataset
 * version it read, the caller posts each item's result in batches (no item cap) and then finishes it.
 * Either mode may ask for a held-out draw (`heldOut: {count, seed}`, #72), recorded on the run.
 */
import type { Context } from "hono";

import {
  runExperiment,
  aggregateRun,
  compareRuns,
  compareRunsPaired,
  drawHeldOut,
  normalizeHeldOutSeed,
  externalResultToItem,
  MAX_RUN_ITEMS,
  HELD_OUT_SPLIT,
  experimentRunSchema,
  experimentRunsListResponseSchema,
  experimentCompareResponseSchema,
  experimentRunItemsAcceptedResponseSchema,
  experimentPairedComparisonResponseSchema,
  externalItemResultsBodySchema,
  runHeldOutRequestSchema,
  errorBody,
  apiError,
  zodFieldErrors,
  type DatasetDetail,
  type ExternalRunWrite,
  type PairedMargins,
  type RateLimiter,
  type RunHeldOut,
  type RunMode,
  type RunVariant,
  type SpanRepository,
  type EvaluatorRepository,
  type JudgeClient,
  type EvaluatorJudges,
} from "@looptrace/core";
import {
  ProviderBreakerOpenError,
  type ReplayClient,
} from "@looptrace/core/provider";

import { getPrincipal } from "../auth/middleware.js";
import { experimentRunsStarted, experimentRowsScored, experimentRunsUnavailable } from "../metrics.js";

/** Deps the experiment routes need (wired by the composition root — reuses the replay client + limiter). */
export interface ExperimentApiDeps {
  spanRepo: SpanRepository;
  /** Reuses the enabled evaluators for per-row scoring (the M36 repo). */
  evaluatorRepo: EvaluatorRepository;
  /** null = no provider configured → the run fails closed (503). */
  chat: ReplayClient | null;
  /**
   * The pinned LLM judge (or null when unconfigured). When present, `llm_judge` evaluators ALSO score the
   * replayed output — so the run shows a real quality A/B, not just rule verdicts. Reuses the SAME provider
   * config as chat/copilot (D1); null → the run scores rules only (no extra billable call).
   */
  judge: JudgeClient | null;
  /** The judges of evaluators that name their own endpoint (absent: those evaluators do not score). */
  judges?: EvaluatorJudges;
  /** Per-workspace billable-abuse guard (429) — one run = one acquire; the 25-item cap bounds per-run calls. */
  limiter: RateLimiter;
  /** Injected clock (ms) — defaults to Date.now. */
  now?: () => number;
}

const MAX_NAME_LEN = 120;
const MAX_PROMPT_LEN = 8192;
const MAX_MODEL_LEN = 256;

/** A validated create-run body. */
interface RunBody {
  datasetId: string;
  name: string;
  mode: RunMode;
  variant: RunVariant;
  datasetVersion?: number;
  heldOut?: { count: number; seed: string };
}

/** Validate the run body. Throws a code string on any violation. */
function parseRunBody(body: unknown, mode: RunMode): RunBody {
  if (typeof body !== "object" || body === null || Array.isArray(body)) throw "INVALID_BODY";
  const b = body as { datasetId?: unknown; name?: unknown; variant?: unknown; datasetVersion?: unknown; heldOut?: unknown };
  if (typeof b.datasetId !== "string" || b.datasetId.length === 0) throw "INVALID_BODY";
  const name = typeof b.name === "string" && b.name.trim() ? b.name.trim().slice(0, MAX_NAME_LEN) : `run ${new Date().toISOString().slice(0, 19)}`;
  const variant: RunVariant = {};
  if (b.variant !== undefined) {
    if (typeof b.variant !== "object" || b.variant === null || Array.isArray(b.variant)) throw "INVALID_BODY";
    const v = b.variant as { name?: unknown; model?: unknown; promptOverride?: unknown };
    if (v.name !== undefined) {
      if (typeof v.name !== "string" || v.name.length > MAX_NAME_LEN) throw "INVALID_BODY";
      const t = v.name.trim();
      if (t) variant.name = t;
    }
    if (v.model !== undefined) {
      if (typeof v.model !== "string" || v.model.length > MAX_MODEL_LEN) throw "INVALID_BODY";
      const t = v.model.trim();
      if (t) variant.model = t;
    }
    if (v.promptOverride !== undefined) {
      // An external run calls no model here, so a prompt override would be recorded and never applied.
      if (mode === "external") throw "INVALID_BODY";
      if (typeof v.promptOverride !== "string" || v.promptOverride.length > MAX_PROMPT_LEN) throw "INVALID_BODY";
      const t = v.promptOverride.trim();
      if (t) variant.promptOverride = t;
    }
  }
  // An external run is named by its variant: the comparison says which variant each side ran.
  if (mode === "external" && variant.name === undefined) throw "INVALID_BODY";
  const parsed: RunBody = { datasetId: b.datasetId, name, mode, variant };
  if (b.datasetVersion !== undefined) {
    if (typeof b.datasetVersion !== "number" || !Number.isSafeInteger(b.datasetVersion) || b.datasetVersion < 1) throw "INVALID_BODY";
    parsed.datasetVersion = b.datasetVersion;
  }
  if (b.heldOut !== undefined) {
    const h = runHeldOutRequestSchema.safeParse(b.heldOut);
    const seed = h.success ? normalizeHeldOutSeed(h.data.seed) : null;
    if (!h.success || seed === null) throw "INVALID_BODY";
    parsed.heldOut = { count: h.data.count, seed };
  }
  return parsed;
}

/** `provider` unless the body says `external`; null for any other value. */
function runModeOf(body: unknown): RunMode | null {
  const mode = (body as { mode?: unknown } | null)?.mode;
  if (mode === undefined || mode === "provider") return "provider";
  return mode === "external" ? "external" : null;
}

/** The items a run covers: every item, or the held-out draw. Null when the draw asks for more than there are. */
function runItemsOf(
  dataset: DatasetDetail,
  heldOut: RunBody["heldOut"],
): { items: DatasetDetail["items"]; heldOut?: RunHeldOut } | { available: number } {
  if (heldOut === undefined) return { items: dataset.items };
  const pool = dataset.items.filter((it) => it.split === HELD_OUT_SPLIT);
  if (heldOut.count > pool.length) return { available: pool.length };
  const drawn = drawHeldOut(pool.map((it) => it.traceId), heldOut.count, heldOut.seed);
  const byId = new Map(pool.map((it) => [it.traceId, it]));
  return {
    items: drawn.map((id) => byId.get(id)!),
    heldOut: { seed: heldOut.seed, count: heldOut.count, itemTraceIds: drawn },
  };
}

export async function createExperimentRunHandler(c: Context, deps: ExperimentApiDeps): Promise<Response> {
  const p = getPrincipal(c);
  const ws = p.workspaceId;
  const clock = deps.now ?? Date.now;

  let body: unknown;
  try {
    body = await c.req.json();
  } catch {
    return c.json(errorBody("INVALID_BODY", "invalid json body"), 400);
  }
  const mode = runModeOf(body);
  if (mode === null) {
    return c.json(errorBody("INVALID_BODY", "mode is provider or external"), 400);
  }

  if (mode === "provider") {
    // Rate-limit first (protects the billable endpoint before any work: one run is one acquire). An
    // external run makes no billable call here, so it takes no token.
    const rlNow = clock();
    if (!deps.limiter.tryAcquire(ws, rlNow)) {
      c.header("Retry-After", String(deps.limiter.retryAfterSeconds(ws, rlNow))); // M94
      return c.json(errorBody("RATE_LIMITED", "experiment-run rate limit exceeded"), 429);
    }
    if (deps.chat === null) {
      return c.json(errorBody("RUN_DISABLED", "experiment runs are not configured (no provider)"), 503);
    }
  }

  let parsed: RunBody;
  try {
    parsed = parseRunBody(body, mode);
  } catch (code) {
    // `code` is the domain-thrown code string (INVALID_BODY) — surfaced via apiError (accepts a string).
    return c.json(apiError(typeof code === "string" ? code : "INVALID_BODY", "invalid run body"), 400);
  }

  // Authorize + load the dataset (workspace-scoped; a foreign/absent dataset → 404, NO billable call).
  // Its items and its version come from one snapshot, so the run records the version of what it ran.
  const dataset = await deps.spanRepo.getDataset(parsed.datasetId, ws);
  if (dataset === null) {
    return c.json(errorBody("DATASET_NOT_FOUND", "dataset not found"), 404);
  }
  if (parsed.datasetVersion !== undefined && parsed.datasetVersion !== dataset.version) {
    return c.json(
      errorBody("DATASET_VERSION_CONFLICT", `the dataset is at version ${dataset.version}, not ${parsed.datasetVersion}`),
      409,
    );
  }
  if (dataset.items.length === 0) {
    return c.json(errorBody("EMPTY_DATASET", "the dataset has no items to run"), 400);
  }
  const selected = runItemsOf(dataset, parsed.heldOut);
  if ("available" in selected) {
    return c.json(
      errorBody("NOT_ENOUGH_HELD_OUT", `the dataset has ${selected.available} held-out items, fewer than the draw asks for`),
      400,
    );
  }
  const drawn = selected.heldOut !== undefined ? { heldOut: selected.heldOut } : {};

  if (mode === "external") {
    // The caller runs the items and posts the results; the run waits for them as `running`.
    const run = await deps.spanRepo.createExperimentRun(
      {
        datasetId: parsed.datasetId,
        name: parsed.name,
        mode,
        variant: parsed.variant,
        datasetVersion: dataset.version,
        ...drawn,
        status: "running",
        truncated: false,
        createdBy: p.userId ?? "unknown",
        items: [],
      },
      ws,
    );
    experimentRunsStarted.add(1);
    return c.json(experimentRunSchema.parse(run), 200);
  }

  const chat = deps.chat;
  if (chat === null) {
    // Checked before any read above; repeated here so the provider path holds a client by type.
    return c.json(errorBody("RUN_DISABLED", "experiment runs are not configured (no provider)"), 503);
  }
  const evaluators = await deps.evaluatorRepo.listEvaluators(ws);
  experimentRunsStarted.add(1);
  try {
    const result = await runExperiment(
      {
        items: selected.items.map((it) => ({
          traceId: it.traceId,
          ...(it.inputSnapshot !== undefined ? { inputSnapshot: it.inputSnapshot } : {}),
          ...(it.outputSnapshot !== undefined ? { outputSnapshot: it.outputSnapshot } : {}),
        })),
        variant: parsed.variant,
        evaluators,
        workspaceId: ws,
      },
      { replay: chat, now: clock, judge: deps.judge, ...(deps.judges ? { judges: deps.judges } : {}) },
    );
    experimentRowsScored.add(result.items.length);
    const run = await deps.spanRepo.createExperimentRun(
      {
        datasetId: parsed.datasetId,
        name: parsed.name,
        mode,
        variant: parsed.variant,
        datasetVersion: dataset.version,
        ...drawn,
        status: result.status,
        truncated: result.truncated,
        createdBy: p.userId ?? "unknown",
        items: result.items,
      },
      ws,
    );
    return c.json(experimentRunSchema.parse(run), 200);
  } catch (err) {
    // A total run failure (e.g. the store) fails closed — surface it, never a fabricated run.
    experimentRunsUnavailable.add(1);
    // Distinguish a circuit-open outage (503 — provider down, retry later) from a per-call provider/store
    // error (502), consistent with the copilot/replay handlers (M118 review LOW).
    if (err instanceof ProviderBreakerOpenError) {
      return c.json(errorBody("RUN_UNAVAILABLE", "provider circuit open — temporarily unavailable"), 503);
    }
    return c.json(errorBody("RUN_UNAVAILABLE", String(err)), 502);
  }
}

/** The error answer for an external-run write that did not apply. */
function refusedWrite(c: Context, write: Exclude<ExternalRunWrite, { outcome: "ok" }>): Response {
  switch (write.outcome) {
    case "not_found":
      return c.json(errorBody("RUN_NOT_FOUND", "run not found"), 404);
    case "not_external":
      return c.json(errorBody("RUN_NOT_EXTERNAL", "only an external run takes posted results"), 409);
    case "finished":
      return c.json(errorBody("RUN_FINISHED", "the run is finished and takes no more results"), 409);
    case "unknown_items":
      return c.json(
        errorBody(
          "UNKNOWN_ITEMS",
          "these items are not in the run's dataset or its held-out draw; nothing was stored",
          write.itemTraceIds.slice(0, 50).map((id) => ({ field: "items.datasetItemTraceId", issue: id })),
        ),
        400,
      );
  }
}

/**
 * `POST /v1/experiment-runs/:runId/items`: store a batch of an external run's results. Idempotent per
 * (run, item): a retried batch leaves the run as one delivery would. A run takes any number of batches.
 */
export async function postExternalRunItemsHandler(c: Context, deps: ExperimentApiDeps): Promise<Response> {
  const ws = getPrincipal(c).workspaceId;
  let body: unknown;
  try {
    body = await c.req.json();
  } catch {
    return c.json(errorBody("INVALID_BODY", "invalid json body"), 400);
  }
  const parsed = externalItemResultsBodySchema.safeParse(body);
  if (!parsed.success) {
    return c.json(errorBody("INVALID_BODY", "invalid results body", zodFieldErrors(parsed.error)), 400);
  }
  const ids = parsed.data.items.map((i) => i.datasetItemTraceId);
  if (new Set(ids).size !== ids.length) {
    return c.json(errorBody("INVALID_BODY", "a batch names each item at most once"), 400);
  }
  const write = await deps.spanRepo.recordExternalRunItems(
    c.req.param("runId") ?? "",
    parsed.data.items.map(externalResultToItem),
    ws,
  );
  if (write.outcome !== "ok") return refusedWrite(c, write);
  experimentRowsScored.add(parsed.data.items.length);
  return c.json(
    experimentRunItemsAcceptedResponseSchema.parse({ accepted: parsed.data.items.length, run: write.run }),
    200,
  );
}

/** `POST /v1/experiment-runs/:runId/finish`: end an external run. Finishing a finished run answers it as it is. */
export async function finishExternalRunHandler(c: Context, deps: ExperimentApiDeps): Promise<Response> {
  const ws = getPrincipal(c).workspaceId;
  const runId = c.req.param("runId") ?? "";
  const write = await deps.spanRepo.finishExternalRun(runId, ws);
  if (write.outcome === "ok") return c.json(experimentRunSchema.parse(write.run), 200);
  if (write.outcome === "finished") {
    const run = await deps.spanRepo.getExperimentRun(runId, ws);
    if (run !== null) {
      const { items: _items, ...withoutItems } = run;
      return c.json(experimentRunSchema.parse(withoutItems), 200);
    }
  }
  return refusedWrite(c, write);
}

/** A non-negative margin from the query, undefined when absent; null when present and not a number >= 0. */
function marginParam(raw: string | undefined): number | undefined | null {
  if (raw === undefined || raw === "") return undefined;
  const n = Number(raw);
  return Number.isFinite(n) && n >= 0 ? n : null;
}

/**
 * `GET /v1/experiment-runs/paired-comparison?baseline=&candidate=`: pair two finished runs of the same
 * dataset version item by item, and compare pass rate, score, cost and latency with their standard error,
 * a 95% interval, the minimum detectable effect and, for each metric given a margin, a non-inferiority
 * verdict. Margins: `passRateMargin` (a proportion), `scoreMargin`, `costMargin` (USD), `latencyMargin` (ms).
 */
export async function pairedComparisonHandler(c: Context, deps: ExperimentApiDeps): Promise<Response> {
  const ws = getPrincipal(c).workspaceId;
  const baselineId = c.req.query("baseline") ?? "";
  const candidateId = c.req.query("candidate") ?? "";
  if (baselineId === "" || candidateId === "") {
    return c.json(errorBody("INVALID_QUERY", "baseline and candidate run ids are required"), 400);
  }
  if (baselineId === candidateId) {
    return c.json(errorBody("INVALID_QUERY", "baseline and candidate must be two runs"), 400);
  }
  const margins: PairedMargins = {};
  const names = [
    ["passRateMargin", "passRate"],
    ["scoreMargin", "score"],
    ["costMargin", "costUsd"],
    ["latencyMargin", "latencyMs"],
  ] as const;
  for (const [param, metric] of names) {
    const m = marginParam(c.req.query(param));
    if (m === null) {
      return c.json(errorBody("INVALID_QUERY", `${param} is a number >= 0`, [{ field: param, issue: "expected a number >= 0" }]), 400);
    }
    if (m !== undefined) margins[metric] = m;
  }
  const [baseline, candidate] = await Promise.all([
    deps.spanRepo.getExperimentRun(baselineId, ws),
    deps.spanRepo.getExperimentRun(candidateId, ws),
  ]);
  // A foreign run is absent: existence never leaks across workspaces.
  if (baseline === null || candidate === null) {
    return c.json(errorBody("RUN_NOT_FOUND", "run not found"), 404);
  }
  if (baseline.status === "running" || candidate.status === "running") {
    return c.json(errorBody("RUN_NOT_FINISHED", "both runs must be finished before they are compared"), 409);
  }
  if (baseline.datasetId !== candidate.datasetId) {
    return c.json(errorBody("RUNS_NOT_PAIRABLE", "the runs are over different datasets"), 409);
  }
  if (baseline.datasetVersion === undefined || candidate.datasetVersion === undefined) {
    return c.json(errorBody("RUNS_NOT_PAIRABLE", "a run recorded before dataset versions cannot be paired"), 409);
  }
  if (baseline.datasetVersion !== candidate.datasetVersion) {
    return c.json(
      errorBody(
        "RUNS_NOT_PAIRABLE",
        `the runs used dataset versions ${baseline.datasetVersion} and ${candidate.datasetVersion}`,
      ),
      409,
    );
  }
  const comparison = compareRunsPaired(baseline.items ?? [], candidate.items ?? [], margins);
  return c.json(
    experimentPairedComparisonResponseSchema.parse({
      baselineRunId: baseline.id,
      candidateRunId: candidate.id,
      datasetId: baseline.datasetId,
      datasetVersion: baseline.datasetVersion,
      ...comparison,
    }),
    200,
  );
}

export async function listExperimentRunsHandler(c: Context, deps: ExperimentApiDeps): Promise<Response> {
  const ws = getPrincipal(c).workspaceId;
  const datasetId = c.req.query("datasetId");
  const runs = await deps.spanRepo.listExperimentRuns(datasetId && datasetId.length > 0 ? datasetId : undefined, ws);
  return c.json(experimentRunsListResponseSchema.parse({ runs }), 200);
}

export async function getExperimentRunHandler(c: Context, deps: ExperimentApiDeps): Promise<Response> {
  const ws = getPrincipal(c).workspaceId;
  const run = await deps.spanRepo.getExperimentRun(c.req.param("runId") ?? "", ws);
  return run ? c.json(experimentRunSchema.parse(run), 200) : c.json(errorBody("RUN_NOT_FOUND", "run not found"), 404);
}

/**
 * Compare 2+ runs by id: returns the runs (with items) for the client to align by source trace, plus the
 * signed aggregate `deltas` of the first two (pure `compareRuns` over the re-derived per-run aggregates —
 * the single source of truth `aggregateRun`). A foreign/absent id is silently dropped (workspace-scoped
 * get returns null) so existence never leaks; `deltas` is null when fewer than two runs resolve.
 */
export async function compareExperimentRunsHandler(c: Context, deps: ExperimentApiDeps): Promise<Response> {
  const ws = getPrincipal(c).workspaceId;
  const ids = (c.req.query("ids") ?? "").split(",").map((s) => s.trim()).filter(Boolean).slice(0, 5);
  if (ids.length < 2) {
    return c.json(errorBody("INVALID_BODY", "compare needs at least 2 run ids (?ids=a,b)"), 400);
  }
  const runs = (await Promise.all(ids.map((id) => deps.spanRepo.getExperimentRun(id, ws)))).filter(
    (r): r is NonNullable<typeof r> => r !== null,
  );
  const [a, b] = runs;
  const deltas = a && b ? compareRuns(aggregateRun(a.items ?? []), aggregateRun(b.items ?? [])) : null;
  return c.json(experimentCompareResponseSchema.parse({ runs, deltas }), 200);
}

export { MAX_RUN_ITEMS };

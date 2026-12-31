/**
 * `LoopTraceReadClient` — the typed read/write surface of `@looptrace/sdk` (M103).
 *
 * One typed method per route. Responses are typed from the generated OpenAPI
 * (`../__generated__/openapi.ts`) for zod-backed routes, or hand-authored (drift-guarded by a contract
 * test) for the bare-`c.json` routes; requests map a small typed options object to the snake_case query.
 *
 * The shared HTTP transport (constructor, edge-safe URL composition, bounded-retry `send`/`request`,
 * typed error mapping) lives in {@link LoopTraceReadTransport} (`./transport.ts`, split out in M117 to keep
 * this file under the size budget). This class extends it and adds one public method per route.
 *
 * Auth is a `looptrace_live_*` key sent as `Authorization: Bearer <key>`; the per-tenant key resolves the
 * workspace at the edge, so the client NEVER sends a workspace parameter (data-plane invariant 2/3).
 */
import { LoopTraceReadTransport } from "./transport.js";
import type {
  AddDatasetItemBody,
  AgentCatalogResponse,
  AnnotateBody,
  AnnotationKey,
  AnnotationsResponse,
  AskCopilotBody,
  AskCopilotResponse,
  AskFeedbackBody,
  Capabilities,
  CompareExperimentRunsResponse,
  CopilotFeedbackRecord,
  CostByPeriodOptions,
  CostByPeriodResponse,
  CreateDatasetBody,
  CreateEvaluatorBody,
  CreateExperimentRunBody,
  Dataset,
  DatasetDetail,
  DatasetsResponse,
  EnqueueLabelingBody,
  EvaluatorMetricsResponse,
  EvaluatorRecord,
  EvaluatorUpdateBody,
  ExperimentRun,
  ExperimentRunItemsAcceptedResponse,
  ExportLabelingBody,
  ExternalItemResultsBody,
  MonitorBody,
  MonitorBreachesResponse,
  MonitorRecord,
  LabelingQueueItem,
  LabelingQueuePage,
  ListEvaluatorsResponse,
  ListExperimentRunsResponse,
  ListGuardsResponse,
  ListLabelingQueueOptions,
  ListSessionsOptions,
  ListTracesOptions,
  MetricsRangeOptions,
  NorthStarResponse,
  ObservabilityOptions,
  PairedComparisonOptions,
  PairedComparisonResponse,
  ObservabilityResponse,
  ReplaySessionAck,
  ReplaySessionBody,
  ReplaySpanBody,
  ReplayResult,
  ResolveLabelingBody,
  RunEvaluatorBody,
  RunResult,
  ScoresResponse,
  SessionDetailResponse,
  SessionListResponse,
  Span,
  SpanAttributesOptions,
  SpanFacetsResponse,
  TagBody,
  ToolStatsResponse,
  UsageByUserOptions,
  UsageByUserResponse,
  TraceCostResponse,
  TraceListResponse,
  TraceTagsResponse,
  TraceTree,
  UpdateDatasetBody,
  EvaluatorRunJobView,
} from "./types.js";

/** How long `runEvaluator` waits for its job before failing loudly. */
const RUN_JOB_POLL_TIMEOUT_MS = 300_000;
/** Gap between run-job polls. */
const RUN_JOB_POLL_INTERVAL_MS = 500;

// Re-export so existing consumers of `LoopTraceReadClientOptions` from `@looptrace/sdk` (and the barrel
// `index.ts`, which imports it from this module) keep resolving after the M117 transport split.
export type { LoopTraceReadClientOptions } from "./transport.js";

export class LoopTraceReadClient extends LoopTraceReadTransport {
  /** `GET /v1/traces` — paginated, filterable trace list. */
  listTraces(options: ListTracesOptions = {}): Promise<TraceListResponse> {
    return this.request<TraceListResponse>("/v1/traces", {
      status: options.status,
      model: options.model,
      limit: options.limit,
      offset: options.offset,
      session_id: options.sessionId,
      span_query: options.spanQuery,
    });
  }

  /** `GET /v1/spans/{spanId}` — a single enriched span. */
  getSpan(spanId: string): Promise<Span> {
    return this.request<Span>(`/v1/spans/${encodeURIComponent(spanId)}`);
  }

  /** `GET /v1/metrics/observability` — observability time-series + rollups. */
  observability(options: ObservabilityOptions = {}): Promise<ObservabilityResponse> {
    return this.request<ObservabilityResponse>("/v1/metrics/observability", {
      range: options.range,
    });
  }

  /** `GET /v1/sessions` — paginated session list. */
  listSessions(options: ListSessionsOptions = {}): Promise<SessionListResponse> {
    return this.request<SessionListResponse>("/v1/sessions", {
      limit: options.limit,
      offset: options.offset,
    });
  }

  /** `GET /v1/analytics/cost` — cost broken down by period. */
  costByPeriod(options: CostByPeriodOptions = {}): Promise<CostByPeriodResponse> {
    return this.request<CostByPeriodResponse>("/v1/analytics/cost", { period: options.period });
  }

  /** `GET /v1/analytics/tools` — tool-call usage stats. */
  toolStats(): Promise<ToolStatsResponse> {
    return this.request<ToolStatsResponse>("/v1/analytics/tools");
  }

  /**
   * `GET /v1/analytics/usage-by-user` — token and cost consumption grouped by END USER (M140).
   *
   * Every sibling analytics read has had a method here since M117 established read parity; this one
   * shipped with a named OpenAPI component and no client method, so the first-party client that
   * serves all the other reads could not reach it. A value above any ceiling is REFUSED with a
   * typed 400, never clamped — see `UsageByUserOptions`.
   */
  usageByUser(options: UsageByUserOptions = {}): Promise<UsageByUserResponse> {
    return this.request<UsageByUserResponse>("/v1/analytics/usage-by-user", {
      days: options.days,
      limit: options.limit,
      offset: options.offset,
    });
  }

  /** `GET /v1/datasets` — the workspace's datasets, wrapped as `{ datasets: [...] }`. */
  listDatasets(): Promise<DatasetsResponse> {
    return this.request<DatasetsResponse>("/v1/datasets");
  }

  /** `GET /v1` — service discovery: identity, version, and the `/openapi.json` pointer. */
  capabilities(): Promise<Capabilities> {
    return this.request<Capabilities>("/v1");
  }

  // ─── Write surface (M107/M108) — curate datasets + annotate/tag traces. ───
  // These writes pass `retryNetwork: true` because the engine makes them IDEMPOTENT server-side
  // (dataset create-or-get + traceId-item/tag `ON CONFLICT DO NOTHING`, annotation upsert, inherent
  // DELETE, PUT rename), so retrying an ambiguous network/timeout is safe — no double-apply (M108).
  // EXCEPTION: `addDatasetItem` with a synthetic `input` (no `traceId`) is NOT idempotent — see its
  // doc; it passes `retryNetwork:false`. INVARIANT: a NON-idempotent write MUST pass `retryNetwork:false`.

  /** `POST /v1/datasets` — create (or idempotently get) a dataset by name. */
  createDataset(body: CreateDatasetBody): Promise<Dataset> {
    return this.send<Dataset>("POST", "/v1/datasets", { body, retryNetwork: true });
  }

  /** `PUT /v1/datasets/{id}` — rename a dataset (409 `NAME_CONFLICT` if the name is taken). */
  updateDataset(datasetId: string, body: UpdateDatasetBody): Promise<Dataset> {
    return this.send<Dataset>("PUT", `/v1/datasets/${encodeURIComponent(datasetId)}`, {
      body,
      retryNetwork: true,
    });
  }

  /** `DELETE /v1/datasets/{id}` — delete a dataset (204 → void). */
  deleteDataset(datasetId: string): Promise<void> {
    return this.send<void>("DELETE", `/v1/datasets/${encodeURIComponent(datasetId)}`, {
      retryNetwork: true,
    });
  }

  /**
   * `POST /v1/datasets/{id}/items` — add a captured trace and/or a synthetic input/output pair.
   *
   * Idempotency is body-dependent (mirrors the engine's dispatch): a `traceId` item is idempotent
   * (`ON CONFLICT DO NOTHING`) → network-retryable; a SYNTHETIC item (`input`, no `traceId`) is NOT —
   * the engine mints a fresh `replay-<uuid>` per call, so a lost-response retry would double-insert.
   * The synthetic path therefore passes `retryNetwork:false` (a network/timeout is surfaced, not retried).
   */
  addDatasetItem(datasetId: string, body: AddDatasetItemBody): Promise<DatasetDetail> {
    const idempotent = typeof body.traceId === "string" && body.traceId.length > 0;
    return this.send<DatasetDetail>("POST", `/v1/datasets/${encodeURIComponent(datasetId)}/items`, {
      body,
      retryNetwork: idempotent,
    });
  }

  /** `DELETE /v1/datasets/{id}/items/{traceId}` — remove an item; returns the updated detail. */
  removeDatasetItem(datasetId: string, traceId: string): Promise<DatasetDetail> {
    return this.send<DatasetDetail>(
      "DELETE",
      `/v1/datasets/${encodeURIComponent(datasetId)}/items/${encodeURIComponent(traceId)}`,
      { retryNetwork: true },
    );
  }

  /** `POST /v1/traces/{traceId}/annotations` — add an annotation (label and/or note). */
  annotateTrace(traceId: string, body: AnnotateBody): Promise<AnnotationsResponse> {
    return this.send<AnnotationsResponse>(
      "POST",
      `/v1/traces/${encodeURIComponent(traceId)}/annotations`,
      { body, retryNetwork: true },
    );
  }

  /**
   * `DELETE /v1/traces/{traceId}/annotations` — remove the one annotation the key names: its `name`
   * and `annotatorKind`, and its `spanId` (absent for the trace-level one). The key travels in the
   * query; the server refuses a delete without `name` or `annotatorKind` (#120).
   */
  deleteAnnotation(traceId: string, key: AnnotationKey): Promise<AnnotationsResponse> {
    const query = new URLSearchParams({ name: key.name, annotatorKind: key.annotatorKind });
    if (key.spanId !== undefined) query.set("spanId", key.spanId);
    return this.send<AnnotationsResponse>(
      "DELETE",
      `/v1/traces/${encodeURIComponent(traceId)}/annotations?${query.toString()}`,
      { retryNetwork: true },
    );
  }

  /** `POST /v1/traces/{traceId}/tags` — add a tag to a trace. */
  tagTrace(traceId: string, body: TagBody): Promise<TraceTagsResponse> {
    return this.send<TraceTagsResponse>("POST", `/v1/traces/${encodeURIComponent(traceId)}/tags`, {
      body,
      retryNetwork: true,
    });
  }

  /** `DELETE /v1/traces/{traceId}/tags?tag=` — remove a tag from a trace. */
  untagTrace(traceId: string, tag: string): Promise<TraceTagsResponse> {
    return this.send<TraceTagsResponse>(
      "DELETE",
      `/v1/traces/${encodeURIComponent(traceId)}/tags`,
      { query: { tag }, retryNetwork: true },
    );
  }

  // ─── Advanced write surface (M111) — evaluators + guards. ───
  // CRUD is idempotent server-side (create/guard upsert on (ws,name); PUT/DELETE inherent) → retryable.
  // EXCEPTION: `runEvaluator` scores spans (billable for llm_judge) → `retryNetwork:false` (M108 lesson).

  /** `POST /v1/evaluators` — create (or upsert-by-name) an evaluator. */
  createEvaluator(body: CreateEvaluatorBody): Promise<EvaluatorRecord> {
    return this.send<EvaluatorRecord>("POST", "/v1/evaluators", { body, retryNetwork: true });
  }

  /** `PUT /v1/evaluators/{id}` — update an evaluator (409 `NAME_CONFLICT` if the name is taken). */
  updateEvaluator(id: string, body: EvaluatorUpdateBody): Promise<EvaluatorRecord> {
    return this.send<EvaluatorRecord>("PUT", `/v1/evaluators/${encodeURIComponent(id)}`, {
      body,
      retryNetwork: true,
    });
  }

  /** `DELETE /v1/evaluators/{id}` — delete an evaluator. */
  deleteEvaluator(id: string): Promise<void> {
    return this.send<void>("DELETE", `/v1/evaluators/${encodeURIComponent(id)}`, {
      retryNetwork: true,
    });
  }

  /**
   * `POST /v1/evaluators/{id}/run` — score spans with an evaluator. NON-idempotent (each run writes
   * fresh verdicts, billable for `llm_judge`) → NOT network-retried, so a lost response never
   * double-scores (M108 lesson).
   */
  async runEvaluator(id: string, body: RunEvaluatorBody = {}): Promise<RunResult> {
    // M133 made the endpoint asynchronous: it accepts with 202 and returns a job
    // to poll. This method keeps its synchronous signature — an SDK consumer
    // asked for a result, not a job handle — by submitting and then polling to a
    // terminal state. Without this the client returned a job view typed as a
    // RunResult, so `written` read `undefined` at every call site.
    const job = await this.send<EvaluatorRunJobView>(
      "POST",
      `/v1/evaluators/${encodeURIComponent(id)}/run`,
      { body, retryNetwork: false },
    );
    const done = await this.pollRunJob(job.id);
    if (done.status === "failed") {
      throw new Error(
        `evaluator run failed: ${done.errorMessage ?? "unknown error"}`,
      );
    }
    return {
      evaluator: done.evaluatorName,
      written: done.scored,
      skipped: done.skipped,
      truncated: done.truncated,
      errors: done.errorDetails,
    };
  }

  /**
   * Poll a run job to a terminal state.
   *
   * Bounded, and it FAILS rather than returning a partial result — a caller that
   * received a half-finished RunResult would under-report `written` with no way
   * to tell that from a genuinely small run. Reads are idempotent, so the poll
   * is network-retryable even though the submit above is not.
   */
  private async pollRunJob(jobId: string): Promise<EvaluatorRunJobView> {
    const deadline = Date.now() + RUN_JOB_POLL_TIMEOUT_MS;
    while (Date.now() < deadline) {
      const job = await this.send<EvaluatorRunJobView>(
        "GET",
        `/v1/evaluator-run-jobs/${encodeURIComponent(jobId)}`,
        { retryNetwork: true },
      );
      if (job.status === "completed" || job.status === "failed") return job;
      await new Promise((r) => setTimeout(r, RUN_JOB_POLL_INTERVAL_MS));
    }
    throw new Error(
      `evaluator run job ${jobId} did not finish within ${RUN_JOB_POLL_TIMEOUT_MS}ms`,
    );
  }

  /** `POST /v1/guards` — create (or upsert) a guard over an evaluator's verdict. */
  createMonitor(body: MonitorBody): Promise<MonitorRecord> {
    return this.send<MonitorRecord>("POST", "/v1/guards", { body, retryNetwork: true });
  }

  /** `DELETE /v1/guards/{id}` — delete a guard. */
  deleteMonitor(id: string): Promise<void> {
    return this.send<void>("DELETE", `/v1/guards/${encodeURIComponent(id)}`, { retryNetwork: true });
  }

  // ─── Labeling queue + copilot ask-feedback (M112). ───

  /** `POST /v1/traces/{traceId}/enqueue-for-labeling` — queue a span for human review (idempotent). */
  enqueueForLabeling(traceId: string, body: EnqueueLabelingBody): Promise<LabelingQueueItem> {
    return this.send<LabelingQueueItem>(
      "POST",
      `/v1/traces/${encodeURIComponent(traceId)}/enqueue-for-labeling`,
      { body, retryNetwork: true },
    );
  }

  /**
   * `POST /v1/labeling-queue/{itemId}/resolve` — resolve a queue item with a label.
   * Conservative `retryNetwork:false` (a resolve is a state transition whose idempotency under
   * concurrent resolution is not verified here — never auto-retry an ambiguous network failure).
   */
  resolveLabelingItem(itemId: string, body: ResolveLabelingBody): Promise<LabelingQueueItem> {
    return this.send<LabelingQueueItem>(
      "POST",
      `/v1/labeling-queue/${encodeURIComponent(itemId)}/resolve`,
      { body, retryNetwork: false },
    );
  }

  /**
   * `POST /v1/labeling-queue/export-as-dataset` — export resolved items as a golden dataset.
   * Conservative `retryNetwork:false` (it creates + populates a dataset — the create-class risk).
   */
  exportLabelingAsDataset(body: ExportLabelingBody): Promise<Dataset> {
    return this.send<Dataset>("POST", "/v1/labeling-queue/export-as-dataset", {
      body,
      retryNetwork: false,
    });
  }

  /** `POST /v1/traces/{traceId}/ask/feedback` — thumbs up/down on a copilot turn (upsert, idempotent). */
  submitAskFeedback(traceId: string, body: AskFeedbackBody): Promise<CopilotFeedbackRecord> {
    return this.send<CopilotFeedbackRecord>(
      "POST",
      `/v1/traces/${encodeURIComponent(traceId)}/ask/feedback`,
      { body, retryNetwork: true },
    );
  }

  /** `DELETE /v1/traces/{traceId}/ask/feedback?turnId=` — retract a copilot-turn vote (204, idempotent). */
  deleteAskFeedback(traceId: string, turnId: string): Promise<void> {
    return this.send<void>("DELETE", `/v1/traces/${encodeURIComponent(traceId)}/ask/feedback`, {
      query: { turnId },
      retryNetwork: true,
    });
  }

  // ─── Experiment runs + span replay (M113). ───
  // All THREE launch billable provider work → NON-idempotent → `retryNetwork:false`: a lost-response
  // retry would re-run/re-bill (the M108/M94 double-bill class). Never auto-retried.

  /** `POST /v1/experiment-runs` — launch a dataset × variant experiment run (billable, not retried). */
  createExperimentRun(body: CreateExperimentRunBody): Promise<ExperimentRun> {
    return this.send<ExperimentRun>("POST", "/v1/experiment-runs", { body, retryNetwork: false });
  }

  /**
   * `POST /v1/experiment-runs/{runId}/items`: store a batch of an external run's results (1 to 500).
   * Idempotent per (run, item) on the engine, so an ambiguous network failure is retried.
   */
  postExperimentRunItems(runId: string, body: ExternalItemResultsBody): Promise<ExperimentRunItemsAcceptedResponse> {
    return this.send<ExperimentRunItemsAcceptedResponse>(
      "POST",
      `/v1/experiment-runs/${encodeURIComponent(runId)}/items`,
      { body, retryNetwork: true },
    );
  }

  /** `POST /v1/experiment-runs/{runId}/finish`: end an external run (finishing it again answers it as it is). */
  finishExperimentRun(runId: string): Promise<ExperimentRun> {
    return this.send<ExperimentRun>("POST", `/v1/experiment-runs/${encodeURIComponent(runId)}/finish`, {
      retryNetwork: true,
    });
  }

  /**
   * `GET /v1/experiment-runs/paired-comparison`: pair two finished runs of the same dataset version
   * item by item. A metric given a margin gets a non-inferiority verdict.
   */
  pairedComparison(options: PairedComparisonOptions): Promise<PairedComparisonResponse> {
    const m = options.margins ?? {};
    return this.request<PairedComparisonResponse>("/v1/experiment-runs/paired-comparison", {
      baseline: options.baseline,
      candidate: options.candidate,
      passRateMargin: m.passRate,
      scoreMargin: m.score,
      costMargin: m.costUsd,
      latencyMargin: m.latencyMs,
    });
  }

  /** `POST /v1/traces/{traceId}/replay` — re-execute an edited message list (billable, not retried). */
  replaySpan(traceId: string, body: ReplaySpanBody): Promise<ReplayResult> {
    return this.send<ReplayResult>("POST", `/v1/traces/${encodeURIComponent(traceId)}/replay`, {
      body,
      retryNetwork: false,
    });
  }

  /** `POST /v1/replay-sessions` — record a replay-open event (not retried — avoid double-counting). */
  createReplaySession(body: ReplaySessionBody): Promise<ReplaySessionAck> {
    return this.send<ReplaySessionAck>("POST", "/v1/replay-sessions", {
      body,
      retryNetwork: false,
    });
  }

  // ─── M117 read parity — GENERATED (zod-backed) reads. ───
  // Idempotent GETs → the `request` default (retryNetwork:true). Every path is engine-relative so the
  // #49 basePath swap composes /v1/looptrace/... with no per-method work. Types are drift-gated aliases.

  /** `GET /v1/traces/{traceId}/cost` — the trace's cost rollup. */
  getTraceCost(traceId: string): Promise<TraceCostResponse> {
    return this.request<TraceCostResponse>(`/v1/traces/${encodeURIComponent(traceId)}/cost`);
  }

  /** `GET /v1/traces/{traceId}/tags` — a trace's current tags (read side of tag/untag). */
  listTraceTags(traceId: string): Promise<TraceTagsResponse> {
    return this.request<TraceTagsResponse>(`/v1/traces/${encodeURIComponent(traceId)}/tags`);
  }

  /** `GET /v1/traces/{traceId}/annotations` — a trace's annotations (read side of annotate/delete). */
  listTraceAnnotations(traceId: string): Promise<AnnotationsResponse> {
    return this.request<AnnotationsResponse>(`/v1/traces/${encodeURIComponent(traceId)}/annotations`);
  }

  /** `GET /v1/agents` — the derived agent catalog `{ agents: [...] }`. */
  getAgents(): Promise<AgentCatalogResponse> {
    return this.request<AgentCatalogResponse>("/v1/agents");
  }

  /** `GET /v1/analytics/tools/{toolName}/traces` — traces that used a given tool. */
  getToolTraces(toolName: string): Promise<TraceListResponse> {
    return this.request<TraceListResponse>(
      `/v1/analytics/tools/${encodeURIComponent(toolName)}/traces`,
    );
  }

  /** `GET /v1/metrics/north-star` — the north-star aggregate. */
  getNorthStar(): Promise<NorthStarResponse> {
    return this.request<NorthStarResponse>("/v1/metrics/north-star");
  }

  /** `GET /v1/metrics/evaluators` — per-evaluator aggregate `{ evaluators: [...] }`. */
  getEvaluatorMetrics(options: MetricsRangeOptions = {}): Promise<EvaluatorMetricsResponse> {
    return this.request<EvaluatorMetricsResponse>("/v1/metrics/evaluators", { range: options.range });
  }

  /** `GET /v1/metrics/scores` — per-evaluator score aggregation over time. */
  getScores(options: MetricsRangeOptions = {}): Promise<ScoresResponse> {
    return this.request<ScoresResponse>("/v1/metrics/scores", { range: options.range });
  }

  /** `GET /v1/metrics/span-attributes` — facet keys (no `key`) or a key's values (`?key=`). */
  getSpanAttributes(options: SpanAttributesOptions = {}): Promise<SpanFacetsResponse> {
    return this.request<SpanFacetsResponse>("/v1/metrics/span-attributes", { key: options.key });
  }

  /** `GET /v1/sessions/{sessionId}` — a single session's detail (its traces). */
  getSession(sessionId: string): Promise<SessionDetailResponse> {
    return this.request<SessionDetailResponse>(`/v1/sessions/${encodeURIComponent(sessionId)}`);
  }

  /** `GET /v1/datasets/{datasetId}` — a dataset + its items (the detail view). */
  getDataset(datasetId: string): Promise<DatasetDetail> {
    return this.request<DatasetDetail>(`/v1/datasets/${encodeURIComponent(datasetId)}`);
  }

  /** `GET /v1/labeling-queue` — the server-paginated queue page (read side of enqueue/resolve). */
  listLabelingQueue(options: ListLabelingQueueOptions = {}): Promise<LabelingQueuePage> {
    return this.request<LabelingQueuePage>("/v1/labeling-queue", {
      page: options.page,
      pageSize: options.pageSize,
      status: options.status,
      name: options.name,
    });
  }

  /** `GET /v1/labeling-queue/{itemId}` — a single queue item (read side of enqueue/resolve). */
  getLabelingItem(itemId: string): Promise<LabelingQueueItem> {
    return this.request<LabelingQueueItem>(`/v1/labeling-queue/${encodeURIComponent(itemId)}`);
  }

  // ─── M117 read parity — HAND (bare `c.json`, no zod schema) reads. ───
  // The 8 GETs are idempotent → the `request` default (retryNetwork:true). `askCopilot` is a POST
  // scoped observability:read but it launches BILLABLE provider work → `send(..., retryNetwork:false)`
  // so a lost response is never auto-retried into a double-bill (the M108 lesson applied to runEvaluator).
  // Types are hand-authored (no generated schema) and pinned by the T2.3 hermetic contract test.

  /** `GET /v1/traces/{traceId}` — the reconstructed trace tree (root span + recursive children). */
  getTrace(traceId: string): Promise<TraceTree> {
    return this.request<TraceTree>(`/v1/traces/${encodeURIComponent(traceId)}`);
  }

  /** `GET /v1/evaluators` — the workspace's evaluators, wrapped as `{ evaluators: [...] }`. */
  listEvaluators(): Promise<ListEvaluatorsResponse> {
    return this.request<ListEvaluatorsResponse>("/v1/evaluators");
  }

  /** `GET /v1/evaluators/{id}` — a single evaluator (404 `EVALUATOR_NOT_FOUND` when absent). */
  getEvaluator(id: string): Promise<EvaluatorRecord> {
    return this.request<EvaluatorRecord>(`/v1/evaluators/${encodeURIComponent(id)}`);
  }

  /** `GET /v1/guards` — the workspace's guards, wrapped as `{ guards: [...] }`. */
  listMonitors(): Promise<ListGuardsResponse> {
    return this.request<ListGuardsResponse>("/v1/guards");
  }

  /** `GET /v1/guards/{id}/breaches` — the trace ids a guard flagged, wrapped as `{ traceIds: [...] }`. */
  getMonitorBreaches(id: string): Promise<MonitorBreachesResponse> {
    return this.request<MonitorBreachesResponse>(`/v1/guards/${encodeURIComponent(id)}/breaches`);
  }

  /** `GET /v1/experiment-runs?datasetId=` — the workspace's runs (optionally scoped to a dataset). */
  listExperimentRuns(options: { datasetId?: string } = {}): Promise<ListExperimentRunsResponse> {
    return this.request<ListExperimentRunsResponse>("/v1/experiment-runs", {
      datasetId: options.datasetId,
    });
  }

  /** `GET /v1/experiment-runs/{runId}` — a single run + its items (404 `RUN_NOT_FOUND` when absent). */
  getExperimentRun(runId: string): Promise<ExperimentRun> {
    return this.request<ExperimentRun>(`/v1/experiment-runs/${encodeURIComponent(runId)}`);
  }

  /**
   * `GET /v1/experiment-runs/compare?ids=a,b` — compare 2-5 runs. The run-id list is joined into the
   * `ids` QUERY param (comma-separated), NOT a path segment (the engine `?ids=a,b` contract); the engine
   * returns a typed 400 `INVALID_BODY` when fewer than 2 ids are supplied.
   */
  compareExperimentRuns(ids: string[]): Promise<CompareExperimentRunsResponse> {
    return this.request<CompareExperimentRunsResponse>("/v1/experiment-runs/compare", {
      ids: ids.join(","),
    });
  }

  /**
   * `POST /v1/traces/{traceId}/ask` — ask the copilot about a trace (optionally a specific span).
   * Scoped `observability:read` but it launches BILLABLE provider work → `retryNetwork:false`: a lost
   * response surfaces a typed `LoopTraceApiError`, never an auto-retry into a double-bill (M108 lesson). The
   * engine fails closed with `503 COPILOT_DISABLED` when no provider is configured.
   */
  askCopilot(traceId: string, body: AskCopilotBody): Promise<AskCopilotResponse> {
    return this.send<AskCopilotResponse>("POST", `/v1/traces/${encodeURIComponent(traceId)}/ask`, {
      body,
      retryNetwork: false,
    });
  }
}

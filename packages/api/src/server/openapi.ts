/**
 * M96 — the machine-readable API contract. The component schemas are GENERATED from the existing
 * Zod DTOs (Rule 9 — never a hand-maintained spec); the path list is derived from the LIVE Hono
 * router (`app.routes`) so it can never drift from what is actually mounted. A customer developer
 * fetches `/openapi.json`, generates a client, and integrates without reading TypeScript.
 */
import {
  extendZodWithOpenApi,
  OpenAPIRegistry,
  OpenApiGeneratorV3,
} from "@asteasolutions/zod-to-openapi";
import { z } from "zod";
import {
  agentCatalogResponseSchema,
  annotationsResponseSchema,
  costByPeriodResponseSchema,
  usageByUserResponseSchema,
  datasetDetailSchema,
  datasetSchema,
  datasetsResponseSchema,
  evaluatorsResponseSchema,
  metricCatalogResponseSchema,
  labelingQueueItemSchema,
  labelingQueuePageSchema,
  REVIEW_NAME_MAX,
  northStarResponseSchema,
  observabilityResponseSchema,
  scoresResponseSchema,
  sessionDetailResponseSchema,
  sessionListResponseSchema,
  spanFacetsResponseSchema,
  spanSchema,
  toolStatsResponseSchema,
  traceCostSchema,
  traceListResponseSchema,
  traceTagsResponseSchema,
  // M118 (D4) — advanced WRITE response components (server-side zod → GENERATED SDK types).
  evaluatorRecordSchema,
  evaluatorsListResponseSchema,
  calibrationRecordSchema,
  calibrationRequestSchema,
  evaluatorSchema,
  monitorSchema,
  calibrationsListResponseSchema,
  evaluationsListResponseSchema,
  monitorRecordSchema,
  createdMonitorRecordSchema,
  monitorDeliveriesResponseSchema,
  monitorsListResponseSchema,
  runResultResponseSchema,
  experimentRunSchema,
  experimentRunsListResponseSchema,
  experimentCompareResponseSchema,
  experimentRunItemsAcceptedResponseSchema,
  experimentPairedComparisonResponseSchema,
  experimentRunCreateBodySchema,
  externalItemResultsBodySchema,
  datasetItemCreateBodySchema,
  askCopilotResponseSchema,
  copilotFeedbackRecordSchema,
  replayResponseSchema,
  traceTreeNodeSchema,
  // #120 — the bodies and answers of the routes that check by hand or answered without a schema.
  traceTagBodySchema,
  datasetNameBodySchema,
  annotationBodySchema,
  enqueueForLabelingBodySchema,
  labelResolutionBodySchema,
  labelingExportBodySchema,
  askCopilotBodySchema,
  askFeedbackBodySchema,
  replaySessionBodySchema,
  replaySessionRecordedSchema,
  runIngestBodySchema,
  otlpTraceRequestSchema,
  otlpExportResponseSchema,
  monitorBreachWindowResponseSchema,
  monitorBreachesResponseSchema,
  livenessResponseSchema,
  readinessResponseSchema,
  versionResponseSchema,
  evaluatorRunJobResponseSchema,
  promptUsageResponseSchema,
  sessionCoherenceResponseSchema,
  listTracesOptionsSchema,
  evaluationListQuerySchema,
  observabilityRangeSchema,
  MAX_PROMPT_USAGE_WINDOW_DAYS,
  MAX_WINDOW_DAYS,
  MAX_LIMIT,
  MAX_OFFSET,
} from "@looptrace/core";
import { syntheticCaseJobResponseSchema, syntheticCasesRequestSchema } from "@looptrace/core/evaluation";

import { evaluatorRunRequestSchema, evaluatorUpdateSchema } from "./handlers/evaluators.js";
import { replayRequestBodySchema } from "./handlers/replay.js";

extendZodWithOpenApi(z);

/**
 * Named response DTOs surfaced as OpenAPI components (generated from the Zod source of truth).
 * Built lazily (at request time, not module load) so importing this module does no work and does
 * not touch the core DTO exports — keeps composition-root boot tests that mock `@looptrace/core`
 * from tripping on an unused export.
 */
function namedSchemas(): Record<string, z.ZodTypeAny> {
  const apiErrorSchema = z
    .object({
      code: z.string(),
      message: z.string(),
      details: z.array(z.object({ field: z.string(), issue: z.string() })).optional(),
    })
    .openapi("ApiError");
  return {
    ApiError: apiErrorSchema,
    Span: spanSchema,
    TraceListResponse: traceListResponseSchema,
    ObservabilityResponse: observabilityResponseSchema,
    SessionListResponse: sessionListResponseSchema,
    CostByPeriodResponse: costByPeriodResponseSchema,
    UsageByUserResponse: usageByUserResponseSchema,
    ToolStatsResponse: toolStatsResponseSchema,
    Dataset: datasetSchema,
    DatasetsResponse: datasetsResponseSchema,
    DatasetDetail: datasetDetailSchema,
    TraceTagsResponse: traceTagsResponseSchema,
    AnnotationsResponse: annotationsResponseSchema,
    // M117 — read-parity zod response components (the GENERATED half of ADR D1). Each is a route that
    // `.parse()`s a zod DTO, so surfacing it as a named component lets `openapi-typescript` emit a
    // typed schema the SDK aliases (drift-gated) instead of a hand-authored type that can drift.
    TraceCostResponse: traceCostSchema,
    AgentCatalogResponse: agentCatalogResponseSchema,
    NorthStarResponse: northStarResponseSchema,
    EvaluatorsResponse: evaluatorsResponseSchema,
    MetricCatalogResponse: metricCatalogResponseSchema,
    ScoresResponse: scoresResponseSchema,
    SpanFacetsResponse: spanFacetsResponseSchema,
    SessionDetailResponse: sessionDetailResponseSchema,
    LabelingQueuePage: labelingQueuePageSchema,
    LabelingQueueItem: labelingQueueItemSchema,
    // M118 (D4) — advanced write response components.
    EvaluatorRecord: evaluatorRecordSchema,
    EvaluatorsListResponse: evaluatorsListResponseSchema,
    MonitorRecord: monitorRecordSchema,
    CreatedMonitorRecord: createdMonitorRecordSchema,
    MonitorDeliveriesResponse: monitorDeliveriesResponseSchema,
    GuardsListResponse: monitorsListResponseSchema,
    RunResultResponse: runResultResponseSchema,
    CalibrationRecord: calibrationRecordSchema,
    CalibrationsListResponse: calibrationsListResponseSchema,
    EvaluationsListResponse: evaluationsListResponseSchema,
    ExperimentRun: experimentRunSchema,
    ExperimentRunsListResponse: experimentRunsListResponseSchema,
    ExperimentCompareResponse: experimentCompareResponseSchema,
    ExperimentRunItemsAcceptedResponse: experimentRunItemsAcceptedResponseSchema,
    ExperimentPairedComparisonResponse: experimentPairedComparisonResponseSchema,
    // Request bodies (#72, #73): generated from the same Zod schemas, referenced by REQUEST_FOR_ROUTE.
    ExperimentRunCreateBody: experimentRunCreateBodySchema,
    ExternalItemResultsBody: externalItemResultsBodySchema,
    DatasetItemCreateBody: datasetItemCreateBodySchema,
    CalibrationRequestBody: calibrationRequestSchema,
    // The create body of an evaluator, every kind with its config.
    EvaluatorCreateBody: evaluatorSchema,
    // The create body of a monitor, with its span attribute filter (#115).
    MonitorCreateBody: monitorSchema,
    // #78 — synthetic cases from traces: the job request and the job.
    SyntheticCasesRequestBody: syntheticCasesRequestSchema,
    SyntheticCaseJob: syntheticCaseJobResponseSchema,
    AskCopilotResponse: askCopilotResponseSchema,
    CopilotFeedbackRecord: copilotFeedbackRecordSchema,
    ReplayResponse: replayResponseSchema,
    TraceTreeNode: traceTreeNodeComponent(),
    // #120 — every body a handler reads, from the schema it is checked against.
    EvaluatorUpdateBody: evaluatorUpdateSchema,
    EvaluatorRunRequestBody: evaluatorRunRequestSchema,
    ReplayRequestBody: replayRequestBodySchema,
    TraceTagBody: traceTagBodySchema,
    DatasetNameBody: datasetNameBodySchema,
    AnnotationBody: annotationBodySchema,
    EnqueueForLabelingBody: enqueueForLabelingBodySchema,
    LabelResolutionBody: labelResolutionBodySchema,
    LabelingExportBody: labelingExportBodySchema,
    AskCopilotBody: askCopilotBodySchema,
    AskFeedbackBody: askFeedbackBodySchema,
    ReplaySessionBody: replaySessionBodySchema,
    RunIngestBody: runIngestBodySchema,
    OtlpTraceRequest: otlpTraceRequestSchema,
    OtlpTraceRequestProtobuf: z
      .string()
      .openapi({ format: "binary", description: "An OTLP ExportTraceServiceRequest, protobuf encoded." }),
    // #120 — answers the handlers now parse before they send them.
    OtlpExportResponse: otlpExportResponseSchema,
    ReplaySessionRecorded: replaySessionRecordedSchema,
    MonitorBreachWindowResponse: monitorBreachWindowResponseSchema,
    MonitorBreachesResponse: monitorBreachesResponseSchema,
    EvaluatorRunJob: evaluatorRunJobResponseSchema,
    PromptUsageResponse: promptUsageResponseSchema,
    SessionCoherenceResponse: sessionCoherenceResponseSchema,
    LivenessResponse: livenessResponseSchema,
    ReadinessResponse: readinessResponseSchema,
    VersionResponse: versionResponseSchema,
    // #125 — the same trace page as CSV, for `GET /v1/traces?format=csv`.
    TraceListCsv: z.string().openapi({
      description: "The trace page as CSV (one header row, then one row per trace), sent as an attachment.",
    }),
  };
}

/**
 * `TraceTreeNode` as a component: the schema `GET /v1/traces/:traceId` parses its answer with. The generator does
 * not follow `z.lazy`, so the recursive `children` is stated as an array of this same component.
 */
function traceTreeNodeComponent(): z.ZodTypeAny {
  const node = traceTreeNodeSchema as unknown as z.AnyZodObject;
  const children = node.shape["children"] as z.ZodTypeAny;
  return node.extend({
    children: children.openapi({ type: "array", items: { $ref: "#/components/schemas/TraceTreeNode" } }),
  });
}

/**
 * The Zod schema of each component the document names, by component name: what a test checks an answer
 * against when the document points at the component (#125).
 */
export function componentSchemas(): Readonly<Record<string, z.ZodTypeAny>> {
  return namedSchemas();
}

/** The same entry under `/v1/monitors` and its deprecated alias `/v1/guards`, which mount one table. */
function monitorRoutes<T>(entries: Record<string, T>): Record<string, T> {
  const out: Record<string, T> = {};
  for (const [key, value] of Object.entries(entries)) {
    const [method, suffix] = key.split(" ") as [string, string];
    for (const prefix of ["/v1/monitors", "/v1/guards"]) out[`${method} ${prefix}${suffix}`] = value;
  }
  return out;
}

/**
 * Which named response component a mounted route answers with on success. Every documented route has one, or a
 * 204 with no body in SUCCESS_STATUS_FOR_ROUTE: `openapi-response-shapes.test.ts` fails on a route with neither,
 * and the guard every suite runs with checks each answer against its component (#125).
 */
const RESPONSE_FOR_ROUTE: Record<string, string> = {
  "GET /v1/traces": "TraceListResponse",
  "GET /v1/spans/:spanId": "Span",
  "GET /v1/metrics/observability": "ObservabilityResponse",
  "GET /v1/sessions": "SessionListResponse",
  "GET /v1/analytics/cost": "CostByPeriodResponse",
  "GET /v1/analytics/usage-by-user": "UsageByUserResponse",
  "GET /v1/analytics/tools": "ToolStatsResponse",
  "GET /v1/datasets": "DatasetsResponse",
  // M107 — write surface 2xx response components (request bodies are hand-written in the SDK).
  "POST /v1/datasets": "Dataset",
  "PUT /v1/datasets/:datasetId": "Dataset",
  "POST /v1/datasets/:datasetId/items": "DatasetDetail",
  "DELETE /v1/datasets/:datasetId/items/:traceId": "DatasetDetail",
  "POST /v1/traces/:traceId/tags": "TraceTagsResponse",
  "DELETE /v1/traces/:traceId/tags": "TraceTagsResponse",
  "POST /v1/traces/:traceId/annotations": "AnnotationsResponse",
  "DELETE /v1/traces/:traceId/annotations": "AnnotationsResponse",
  // M117 — read-parity zod response components (13 routes → GENERATED SDK types, ADR D1).
  "GET /v1/traces/:traceId/cost": "TraceCostResponse",
  "GET /v1/traces/:traceId/tags": "TraceTagsResponse",
  "GET /v1/traces/:traceId/annotations": "AnnotationsResponse",
  "GET /v1/agents": "AgentCatalogResponse",
  "GET /v1/analytics/tools/:toolName/traces": "TraceListResponse",
  "GET /v1/metrics/north-star": "NorthStarResponse",
  "GET /v1/metrics/evaluators": "EvaluatorsResponse",
  "GET /v1/metrics/catalog": "MetricCatalogResponse",
  "GET /v1/metrics/scores": "ScoresResponse",
  "GET /v1/metrics/span-attributes": "SpanFacetsResponse",
  "GET /v1/sessions/:sessionId": "SessionDetailResponse",
  "GET /v1/datasets/:datasetId": "DatasetDetail",
  "GET /v1/labeling-queue": "LabelingQueuePage",
  "GET /v1/labeling-queue/:itemId": "LabelingQueueItem",
  // M118 (D4) — advanced write routes now carry a server-side zod response DTO (parsed at the boundary).
  "POST /v1/evaluators": "EvaluatorRecord",
  "GET /v1/evaluators": "EvaluatorsListResponse",
  "GET /v1/evaluators/:id": "EvaluatorRecord",
  "PUT /v1/evaluators/:id": "EvaluatorRecord",
  // A run answers 202 with the job to poll; no path answers a RunResultResponse directly (#120).
  "POST /v1/evaluators/:id/run": "EvaluatorRunJob",
  "GET /v1/traces/:traceId": "TraceTreeNode",
  ...monitorRoutes({
    "POST ": "CreatedMonitorRecord",
    "GET ": "GuardsListResponse",
    "GET /:id/deliveries": "MonitorDeliveriesResponse",
    "GET /:id/breaches": "MonitorBreachesResponse",
    "GET /:id/breach-window": "MonitorBreachWindowResponse",
  }),
  "GET /v1/evaluator-run-jobs/:id": "EvaluatorRunJob",
  "POST /v1/evaluators/:id/calibrations": "CalibrationRecord",
  "GET /v1/evaluators/:id/calibrations": "CalibrationsListResponse",
  "GET /v1/evaluators/:id/evaluations": "EvaluationsListResponse",
  "POST /v1/experiment-runs": "ExperimentRun",
  "GET /v1/experiment-runs": "ExperimentRunsListResponse",
  "GET /v1/experiment-runs/:runId": "ExperimentRun",
  "GET /v1/experiment-runs/compare": "ExperimentCompareResponse",
  "GET /v1/experiment-runs/paired-comparison": "ExperimentPairedComparisonResponse",
  "POST /v1/experiment-runs/:runId/items": "ExperimentRunItemsAcceptedResponse",
  "POST /v1/experiment-runs/:runId/finish": "ExperimentRun",
  "POST /v1/traces/:traceId/ask": "AskCopilotResponse",
  "POST /v1/traces/:traceId/ask/feedback": "CopilotFeedbackRecord",
  "POST /v1/traces/:traceId/replay": "ReplayResponse",
  "POST /v1/datasets/:datasetId/synthetic-jobs": "SyntheticCaseJob",
  "GET /v1/datasets/:datasetId/synthetic-jobs/:jobId": "SyntheticCaseJob",
  // #120 — answers the document had no schema for.
  "POST /v1/traces": "OtlpExportResponse",
  "POST /v1/runs": "OtlpExportResponse",
  "POST /v1/replay-sessions": "ReplaySessionRecorded",
  "GET /v1/analytics/prompt-usage": "PromptUsageResponse",
  "POST /v1/traces/:traceId/enqueue-for-labeling": "LabelingQueueItem",
  "POST /v1/labeling-queue/:itemId/resolve": "LabelingQueueItem",
  "POST /v1/labeling-queue/export-as-dataset": "Dataset",
  "GET /v1/sessions/:sessionId/coherence": "SessionCoherenceResponse",
  "POST /v1/sessions/:sessionId/coherence": "SessionCoherenceResponse",
  "GET /v1/health": "LivenessResponse",
  "GET /v1/health/ready": "ReadinessResponse",
  "GET /v1/version": "VersionResponse",
};

/** Other media types a route answers with on success, beyond its JSON answer, each with its own component. */
const OTHER_ANSWER_FOR_ROUTE: Record<string, Readonly<Record<string, string>>> = {
  "GET /v1/traces": { "text/csv": "TraceListCsv" },
};

/** A 204 answer: the route sends no body. */
const NO_CONTENT = { status: "204", description: "No Content", noBody: true } as const;

/** Routes whose success status is not 200 (an async job answers 202 Accepted, a delete 204 No Content). */
const SUCCESS_STATUS_FOR_ROUTE: Record<string, { status: string; description: string; noBody?: boolean }> = {
  "POST /v1/datasets/:datasetId/synthetic-jobs": {
    status: "202",
    description: "Accepted: the job is queued. Poll GET /v1/datasets/{datasetId}/synthetic-jobs/{jobId}.",
  },
  "POST /v1/evaluators/:id/run": {
    status: "202",
    description: "Accepted: the run is queued. Poll GET /v1/evaluator-run-jobs/{id}.",
  },
  "DELETE /v1/datasets/:datasetId": NO_CONTENT,
  "DELETE /v1/evaluators/:id": NO_CONTENT,
  "DELETE /v1/traces/:traceId/ask/feedback": NO_CONTENT,
  ...monitorRoutes({ "DELETE /:id": NO_CONTENT }),
};

/**
 * Whether the document declares what the route `METHOD /path` (Hono's pattern) answers on success, as opposed
 * to a route it lists with no declared answer. A test holds only these routes to their answers (#125).
 */
export function declaresAnswer(key: string): boolean {
  return key in RESPONSE_FOR_ROUTE || key in SUCCESS_STATUS_FOR_ROUTE;
}

/**
 * The body a route reads: the named component of its JSON body, whether the route requires one, and any
 * other media type it takes. Every route whose handler reads a body has an entry (#120); the test
 * `openapi-request-shapes.test.ts` and the guard every suite runs with fail on a body read with none.
 */
interface RequestBody {
  readonly component: string;
  /** False when the handler runs without a body too. */
  readonly required?: boolean;
  /** Other media types the route takes, each with its own component. */
  readonly also?: Readonly<Record<string, string>>;
}

const REQUEST_FOR_ROUTE: Record<string, RequestBody> = {
  "POST /v1/traces": {
    component: "OtlpTraceRequest",
    also: { "application/x-protobuf": "OtlpTraceRequestProtobuf" },
  },
  "POST /v1/runs": { component: "RunIngestBody" },
  "POST /v1/evaluators": { component: "EvaluatorCreateBody" },
  "PUT /v1/evaluators/:id": { component: "EvaluatorUpdateBody" },
  "POST /v1/evaluators/:id/run": { component: "EvaluatorRunRequestBody", required: false },
  ...monitorRoutes({ "POST ": { component: "MonitorCreateBody" } }),
  "POST /v1/datasets": { component: "DatasetNameBody" },
  "PUT /v1/datasets/:datasetId": { component: "DatasetNameBody" },
  "POST /v1/datasets/:datasetId/items": { component: "DatasetItemCreateBody" },
  "POST /v1/experiment-runs": { component: "ExperimentRunCreateBody" },
  "POST /v1/experiment-runs/:runId/items": { component: "ExternalItemResultsBody" },
  "POST /v1/evaluators/:id/calibrations": { component: "CalibrationRequestBody" },
  "POST /v1/datasets/:datasetId/synthetic-jobs": { component: "SyntheticCasesRequestBody" },
  "POST /v1/traces/:traceId/tags": { component: "TraceTagBody" },
  "POST /v1/traces/:traceId/annotations": { component: "AnnotationBody" },
  "POST /v1/traces/:traceId/enqueue-for-labeling": { component: "EnqueueForLabelingBody" },
  "POST /v1/labeling-queue/:itemId/resolve": { component: "LabelResolutionBody" },
  "POST /v1/labeling-queue/export-as-dataset": { component: "LabelingExportBody" },
  "POST /v1/traces/:traceId/ask": { component: "AskCopilotBody" },
  "POST /v1/traces/:traceId/ask/feedback": { component: "AskFeedbackBody" },
  "POST /v1/traces/:traceId/replay": { component: "ReplayRequestBody" },
  "POST /v1/replay-sessions": { component: "ReplaySessionBody" },
};

/**
 * The query parameters each route reads, beyond its path parameters, as the Zod schema of each value:
 * optional or with a default when the handler runs without it. Where the handler parses the query with a
 * schema, the entry takes that schema's fields. Built lazily, for the same reason as `namedSchemas`.
 *
 * Every parameter a handler reads has an entry (#120); `openapi-request-shapes.test.ts` and the guard
 * every suite runs with fail on a parameter read that is not here.
 */
function queryForRoute(): Record<string, Record<string, z.ZodTypeAny>> {
  const traces = listTracesOptionsSchema.shape;
  const evaluations = evaluationListQuerySchema.innerType().shape;
  const range = observabilityRangeSchema.default("24h").describe("The period the figures cover.");
  const positiveInt = z.coerce.number().int().positive();
  const breachWindow = {
    window: positiveInt.describe("The window, in whole seconds before now (400 INVALID_WINDOW without it)."),
  };
  return {
    "GET /v1/traces": {
      status: traces.status,
      model: traces.model,
      from: traces.from.describe("Only traces updated at or after this time (ISO 8601)."),
      to: traces.to.describe("Only traces updated before this time (ISO 8601)."),
      order_by: traces.orderBy,
      dir: traces.dir,
      limit: traces.limit,
      offset: traces.offset,
      format: traces.format.describe("`csv` answers the same page as a CSV attachment."),
      tag: traces.tag.describe("Only traces carrying this tag."),
      q: traces.q.describe("Full-text search over span input and output; empty means no filter."),
      span_query: traces.spanQuery.describe("A span query (`kind:llm status:error model:...`); empty means no filter."),
      min_cost_usd: traces.minCostUsd,
      max_cost_usd: traces.maxCostUsd,
      min_tokens: traces.minTokens,
      max_tokens: traces.maxTokens,
      session_id: traces.sessionId,
    },
    "DELETE /v1/traces/:traceId/tags": {
      tag: z.string().min(1).max(64).describe("The tag to remove (1 to 64 characters after trim)."),
    },
    "DELETE /v1/traces/:traceId/annotations": {
      name: z.string().min(1).describe("The name of the annotation to remove (400 INVALID_QUERY without it)."),
      annotatorKind: z
        .string()
        .min(1)
        .describe("The annotator of the annotation to remove: HUMAN, LLM or CODE, as written (400 INVALID_QUERY without it)."),
      spanId: z.string().optional().describe("The annotated span; absent removes the trace-level annotation."),
    },
    "DELETE /v1/traces/:traceId/ask/feedback": {
      turnId: z.string().min(1).describe("The answer whose feedback to remove."),
    },
    "GET /v1/sessions": {
      limit: z.coerce.number().int().optional().describe("Sessions per page."),
      offset: z.coerce.number().int().optional().describe("Sessions to skip."),
    },
    "GET /v1/metrics/observability": { range },
    "GET /v1/metrics/evaluators": { range },
    "GET /v1/metrics/scores": { range },
    "GET /v1/metrics/span-attributes": {
      key: z
        .string()
        .optional()
        .describe("An attribute key: its values are listed. Without it, the attribute keys are listed."),
    },
    "GET /v1/analytics/prompt-usage": {
      prompt: z.string().min(1).describe("The prompt's name."),
      windowDays: positiveInt.max(MAX_PROMPT_USAGE_WINDOW_DAYS).default(7).describe("Days before now the report covers."),
    },
    "GET /v1/analytics/cost": {
      period: z.enum(["day", "week"]).default("day").describe("The bucket of each point."),
    },
    "GET /v1/analytics/usage-by-user": {
      days: positiveInt.max(MAX_WINDOW_DAYS).default(30).describe("Days before now the report covers."),
      limit: positiveInt.max(MAX_LIMIT).default(50).describe("Users per page."),
      offset: z.coerce.number().int().nonnegative().max(MAX_OFFSET).default(0).describe("Users to skip."),
      bucket: z.enum(["day"]).optional().describe("`day` adds each user's consumption per day."),
    },
    "GET /v1/labeling-queue": {
      status: z.enum(["pending", "resolved"]).optional().describe("Only items in this state; any other value lists every item."),
      name: z
        .string()
        .min(1)
        .max(REVIEW_NAME_MAX)
        .optional()
        .describe("Only items enqueued under this review name; absent lists the items of every review and of none."),
      page: z.coerce.number().int().default(1),
      pageSize: z.coerce.number().int().default(50),
    },
    "GET /v1/evaluators/:id/evaluations": {
      from: evaluations.from.describe("Start of the period over the time each verdict was written (ISO 8601, inclusive)."),
      to: evaluations.to.describe("End of the period (ISO 8601, exclusive)."),
      label: evaluations.label.describe("Only verdicts with this label."),
      cursor: evaluations.cursor.describe("The nextCursor of the previous page."),
      limit: evaluations.limit.describe("Verdicts per page."),
    },
    ...monitorRoutes({ "GET /:id/breach-window": breachWindow }),
    "GET /v1/experiment-runs": {
      datasetId: z.string().optional().describe("Only the runs of this dataset."),
    },
    "GET /v1/experiment-runs/compare": {
      ids: z.string().min(1).describe("Comma-separated run ids, at least 2; the first 5 are compared."),
    },
    "GET /v1/experiment-runs/paired-comparison": {
      baseline: z.string().min(1).describe("The baseline run id."),
      candidate: z.string().min(1).describe("The candidate run id."),
      passRateMargin: z.coerce
        .number()
        .nonnegative()
        .optional()
        .describe("Non-inferiority margin for the pass rate, as a proportion (0.1 is 10 points)."),
      scoreMargin: z.coerce.number().nonnegative().optional().describe("Non-inferiority margin for the mean score."),
      costMargin: z.coerce
        .number()
        .nonnegative()
        .optional()
        .describe("Non-inferiority margin for the mean cost per item, in USD (higher cost is worse)."),
      latencyMargin: z.coerce
        .number()
        .nonnegative()
        .optional()
        .describe("Non-inferiority margin for the mean latency per item, in ms (higher latency is worse)."),
    },
  };
}

/** The OpenAPI parameter objects of one route's query, generated from the Zod schema of each value. */
function queryParameters(shape: Record<string, z.ZodTypeAny>): Record<string, unknown>[] {
  const registry = new OpenAPIRegistry();
  registry.register("Query", z.object(shape));
  const generated = new OpenApiGeneratorV3(registry.definitions).generateComponents().components?.schemas?.[
    "Query"
  ] as { properties: Record<string, Record<string, unknown>>; required?: string[] };
  return Object.keys(shape).map((name) => {
    // A query value is a string or absent, never null, whatever the generator infers for a coerced default.
    const { description, nullable: _nullable, ...schema } = generated.properties[name]!;
    return {
      name,
      in: "query",
      required: generated.required?.includes(name) ?? false,
      ...(description !== undefined ? { description } : {}),
      schema,
    };
  });
}

const HONO_PARAM = /:([A-Za-z0-9_]+)/g;
/** `/v1/spans/:id` → `/v1/spans/{id}` + the extracted path-param names. */
function toOpenApiPath(honoPath: string): { path: string; params: string[] } {
  const params: string[] = [];
  const path = honoPath.replace(HONO_PARAM, (_, name: string) => {
    params.push(name);
    return `{${name}}`;
  });
  return { path, params };
}

/**
 * Routes that are not part of the documented public data surface.
 *
 * B-117 — `/v1/health`, `/v1/health/ready` and `/v1/version` LEFT this set. They answer
 * unauthenticated to anyone who asks, so omitting them from the document hid nothing; it only
 * stopped the ecosystem contract checker — which reads the document and nothing else — from
 * seeing that this service has an operational surface at all.
 *
 * The `healthz` pair stays excluded: it is the same two answers under the pre-contract spelling,
 * and documenting both would publish two names for one thing to every generated client.
 *
 * `/assets/*` is the web bundle (hashed JS and CSS) the same process serves next to the API: files, not
 * operations a client calls (#125).
 *
 * The `/v1/admin` exclusion below is a different kind and stays. Those routes do NOT answer
 * without a credential, so keeping them out of an anonymous spec is least privilege rather than
 * obscurity.
 */
const EXCLUDED = new Set(["/v1/healthz", "/v1/healthz/ready", "/openapi.json", "/v1", "/*"]);

/**
 * A route excluded from the PUBLIC spec. Beyond the infra/discovery set, the admin key-lifecycle
 * surface (`/v1/admin/*`) is deliberately kept out of the unauthenticated `/openapi.json` — it is a
 * platform-admin (Model B broker) surface, not part of a customer client, and publishing the
 * mint/revoke routes to anonymous clients is needless reconnaissance exposure (least privilege).
 */
function isExcluded(path: string): boolean {
  return EXCLUDED.has(path) || path.startsWith("/v1/admin") || path.startsWith("/assets/");
}

export interface MountedRoute {
  method: string;
  path: string;
}

/**
 * M102 (M96 F5) — memoize the generated document by (routes signature, version). The route set is
 * fixed once the app is built, so `/openapi.json` (an unauthenticated endpoint) rebuilds the spec at
 * most once per distinct signature instead of on every request. Bounded (one entry per app shape).
 */
const docCache = new Map<string, Record<string, unknown>>();

/**
 * Build the OpenAPI 3 document. `routes` is `app.routes` from the live Hono app, so the path list
 * always matches what is mounted. `version` stamps `info.version`. Memoized (see docCache).
 */
export function buildOpenApiDocument(routes: MountedRoute[], version = "dev"): Record<string, unknown> {
  const cacheKey = `${version}\n${routes.map((r) => `${r.method} ${r.path}`).join("\n")}`;
  const cached = docCache.get(cacheKey);
  if (cached) return cached;
  // Freeze the cached doc so a future caller mutating the shared object can never poison the cache.
  const doc = Object.freeze(generateOpenApiDocument(routes, version));
  docCache.set(cacheKey, doc);
  return doc;
}

function generateOpenApiDocument(routes: MountedRoute[], version: string): Record<string, unknown> {
  const registry = new OpenAPIRegistry();
  for (const [name, schema] of Object.entries(namedSchemas())) registry.register(name, schema);
  const components = new OpenApiGeneratorV3(registry.definitions).generateComponents();

  const errorRef = { $ref: "#/components/schemas/ApiError" };
  const errorResponse = (desc: string) => ({
    description: desc,
    content: { "application/json": { schema: errorRef } },
  });

  const queryRoutes = queryForRoute();

  // De-dup by "METHOD /path"; skip Hono's ALL/HEAD duplicates and excluded infra routes.
  const seen = new Set<string>();
  const paths: Record<string, Record<string, unknown>> = {};
  for (const r of routes) {
    if (r.method === "ALL" || r.method === "HEAD") continue;
    if (isExcluded(r.path)) continue;
    const key = `${r.method} ${r.path}`;
    if (seen.has(key)) continue;
    seen.add(key);

    const { path, params } = toOpenApiPath(r.path);
    const okSchemaName = RESPONSE_FOR_ROUTE[key];
    const componentRef = (component: string) => ({ schema: { $ref: `#/components/schemas/${component}` } });
    const okContent = {
      "application/json": okSchemaName ? componentRef(okSchemaName) : { schema: { type: "object" } },
      ...Object.fromEntries(
        Object.entries(OTHER_ANSWER_FOR_ROUTE[key] ?? {}).map(([type, component]) => [type, componentRef(component)]),
      ),
    };

    const success = SUCCESS_STATUS_FOR_ROUTE[key] ?? { status: "200", description: "OK" };
    const op: Record<string, unknown> = {
      summary: key,
      responses: {
        [success.status]: success.noBody
          ? { description: success.description }
          : { description: success.description, content: okContent },
        "400": errorResponse("Validation failure — see details[]"),
        "401": errorResponse("Missing or invalid credential"),
        "403": errorResponse("Scope not permitted"),
        "404": errorResponse("Not found"),
      },
    };
    const queryShape = queryRoutes[key];
    const queryParams = queryShape !== undefined ? queryParameters(queryShape) : [];
    if (params.length > 0 || queryParams.length > 0) {
      op["parameters"] = [
        ...params.map((name) => ({
          name,
          in: "path",
          required: true,
          schema: { type: "string" },
        })),
        ...queryParams,
      ];
    }
    const body = REQUEST_FOR_ROUTE[key];
    if (body) {
      op["requestBody"] = {
        required: body.required ?? true,
        content: {
          "application/json": componentRef(body.component),
          ...Object.fromEntries(Object.entries(body.also ?? {}).map(([type, component]) => [type, componentRef(component)])),
        },
      };
    }
    (paths[path] ??= {})[r.method.toLowerCase()] = op;
  }

  // M126 (#59) — emit `paths` and each path's method map in a DETERMINISTIC (sorted) order so the generated
  // snapshot byte-order never tracks route-registration order. Hono matches the served routes independently
  // of this document, so sorting is behavior-preserving for the API and only stabilizes the generated artifact.
  const sortedPaths: Record<string, Record<string, unknown>> = {};
  for (const path of Object.keys(paths).sort()) {
    const methods = paths[path]!;
    const sortedMethods: Record<string, unknown> = {};
    for (const method of Object.keys(methods).sort()) sortedMethods[method] = methods[method];
    sortedPaths[path] = sortedMethods;
  }

  return {
    openapi: "3.0.3",
    info: {
      title: "LoopTrace API",
      version,
      description:
        "Tenant-isolated observability engine. Errors use the {code,message,details?} envelope. " +
        "List responses are paginated as {items,total,limit,offset}. Query params are snake_case; " +
        "JSON response fields are camelCase. A 400 covers both syntactic and semantic validation " +
        "failures at the engine boundary (the edge/BFF maps browser-actionable upstreams separately).",
    },
    paths: sortedPaths,
    components: components.components,
  };
}

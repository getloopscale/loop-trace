/**
 * @looptrace/sdk — instrument a TS/Node agent in ≤10 lines; emit OTLP gen_ai
 * spans to LoopTrace. Thin facade over the OpenTelemetry JS SDK.
 */
export { initLoopTrace, type LoopTrace, type InitOptions } from "./sdk.js";
export { startAgent, recordToolCall, type AgentSpan } from "./agent-span.js";
export { GEN_AI } from "./attributes.js";

// M103 — the typed READ surface: read traces/metrics/sessions/etc. back via a `looptrace_live_*` key.
export { LoopTraceReadClient, type LoopTraceReadClientOptions } from "./read/client.js";
// M104 — the single typed error every read method can throw (switch on `.code`).
export { LoopTraceApiError, type FieldIssue } from "./read/errors.js";
export type {
  TraceListResponse,
  Span,
  ObservabilityResponse,
  SessionListResponse,
  CostByPeriodResponse,
  ToolStatsResponse,
  Dataset,
  DatasetsResponse,
  DatasetDetail,
  TraceTagsResponse,
  AnnotationsResponse,
  Capabilities,
  ListTracesOptions,
  ListSessionsOptions,
  ObservabilityOptions,
  CostByPeriodOptions,
  CreateDatasetBody,
  UpdateDatasetBody,
  AddDatasetItemBody,
  AnnotateBody,
  TagBody,
  RuleConfig,
  JudgeConfig,
  CreateEvaluatorBody,
  EvaluatorRecord,
  EvaluatorUpdateBody,
  MonitorOperator,
  MonitorBody,
  MonitorRecord,
  RunEvaluatorBody,
  RunResult,
  LabelingQueueItem,
  EnqueueLabelingBody,
  ResolveLabelingBody,
  ExportLabelingBody,
  FeedbackLabel,
  AskFeedbackBody,
  CopilotFeedbackRecord,
  RunVariant,
  CreateExperimentRunBody,
  RunScore,
  ExperimentRunItem,
  ExperimentRun,
  ReplayMessage,
  ReplaySpanBody,
  ReplayResult,
  ReplaySessionBody,
  ReplaySessionAck,
  // M117 read parity — GENERATED (zod-backed) response aliases + their option types.
  TraceCostResponse,
  AgentCatalogResponse,
  NorthStarResponse,
  EvaluatorMetricsResponse,
  ScoresResponse,
  SpanFacetsResponse,
  SessionDetailResponse,
  LabelingQueuePage,
  MetricsRangeOptions,
  SpanAttributesOptions,
  ListLabelingQueueOptions,
  // M117 read parity — HAND (bare `c.json`) response + request types.
  TraceTree,
  ListEvaluatorsResponse,
  ListGuardsResponse,
  MonitorBreachesResponse,
  ListExperimentRunsResponse,
  RunCompareDeltas,
  CompareExperimentRunsResponse,
  AskCopilotBody,
  AskCopilotResponse,
} from "./read/types.js";

// M115 — ingest the Claude Code / loopzero-sdk `SDKMessage` output: translate a run to OTLP + record it.
export {
  sdkMessagesToOtlp,
  recordRun,
  LOOPZERO_SERVICE_NAME,
  type OtlpTraces,
  type SdkMessagesToOtlpOptions,
  type LoopZeroRun,
  type RecordRunOptions,
} from "./ingest/loopzero.js";
export type {
  SDKMessage,
  SDKSystemMessage,
  SDKUserMessageEvent,
  SDKAssistantMessage,
  SDKThinkingMessage,
  SDKToolUseMessage,
  SDKStatusMessage,
  SDKTaskMessage,
  SDKRequestMessage,
  SDKObjectDelta,
  TextBlock as SdkTextBlock,
  ToolUseBlock as SdkToolUseBlock,
  TokenUsage as LoopZeroTokenUsage,
  CostBreakdown as LoopZeroCostBreakdown,
  RunResult as LoopZeroRunResult,
} from "./ingest/sdk-message.js";

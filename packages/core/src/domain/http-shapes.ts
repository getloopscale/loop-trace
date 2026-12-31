/**
 * The request bodies and answers of the routes whose handler checks the body by hand or builds its answer
 * without a schema of its own (#120). `/openapi.json` is generated from these schemas, so a client written
 * from the document sends what the handler takes.
 *
 * Each request body below describes what a normalizer accepts (named on the schema); the handler still
 * runs that normalizer, which trims, cuts to length and fills defaults as described. Each answer below is
 * the schema the handler parses its answer with before it sends it.
 */
import { z } from "zod";

import { ANNOTATION_LABEL_MAX, ANNOTATION_NOTE_MAX, DEFAULT_ANNOTATION_NAME, DEFAULT_ANNOTATOR_KIND } from "./observability/annotation.js";
import { TAG_MAX_LENGTH } from "./observability/tags.js";
import { DATASET_NAME_MAX } from "./evaluation/dataset.js";
import { LABEL_MAX, NOTE_MAX, REVIEW_NAME_MAX } from "./evaluation/labeling-queue.js";
import { TURN_ID_MAX } from "./evaluation/copilot-feedback.js";
import { MAX_QUESTION_BYTES } from "./evaluation/copilot.js";

/** The longest name `POST /v1/labeling-queue/export-as-dataset` takes, after trim. Longer is a 400. */
export const LABELING_EXPORT_NAME_MAX = 120;

/** `POST /v1/traces/:traceId/tags` (checked by `normalizeTag`). */
export const traceTagBodySchema = z
  .object({
    tag: z
      .string()
      .min(1)
      .max(TAG_MAX_LENGTH)
      .describe(`Trimmed first; 1 to ${TAG_MAX_LENGTH} characters after trim. Case is kept.`),
  })
  .describe("The tag to add.");

/** `POST /v1/datasets` and `PUT /v1/datasets/:datasetId` (checked by `normalizeDatasetName`). */
export const datasetNameBodySchema = z
  .object({
    name: z
      .string()
      .min(1)
      .describe(`Trimmed first; must not be blank. A longer name is cut to ${DATASET_NAME_MAX} characters.`),
  })
  .describe("The dataset's name.");

/** `POST /v1/traces/:traceId/annotations` (checked by `normalizeAnnotation`). */
export const annotationBodySchema = z
  .object({
    spanId: z.string().optional().describe("The annotated span; absent for an annotation of the whole trace."),
    name: z.string().default(DEFAULT_ANNOTATION_NAME).describe("The annotation's name, cut to 64 characters."),
    annotatorKind: z
      .string()
      .default(DEFAULT_ANNOTATOR_KIND)
      .describe("Who wrote it: HUMAN, LLM or CODE, cut to 32 characters."),
    label: z.string().optional().describe(`Cut to ${ANNOTATION_LABEL_MAX} characters.`),
    note: z.string().optional().describe(`Cut to ${ANNOTATION_NOTE_MAX} characters.`),
  })
  .describe(
    "An annotation needs a label or a note (400 when both are blank). Strings are trimmed; an annotation " +
      "with the same spanId, name and annotatorKind is replaced.",
  );

/** `POST /v1/traces/:traceId/enqueue-for-labeling` (checked by the route). */
export const enqueueForLabelingBodySchema = z
  .object({
    spanId: z.string().min(1).max(256).describe("The span to label."),
    name: z
      .string()
      .min(1)
      .max(REVIEW_NAME_MAX)
      .optional()
      .describe(
        `The review the item is for, such as the judge being calibrated: trimmed, 1 to ${REVIEW_NAME_MAX} characters. ` +
          "A calibration with groundTruth {source: labeling_queue, name} reads only the resolutions of that review. " +
          "Absent for an item of no named review.",
      ),
  })
  .describe(
    "The span of the trace to put in the labeling queue. Idempotent while pending: the same span and name " +
      "(or no name both times) returns the item already waiting.",
  );

/** `POST /v1/labeling-queue/:itemId/resolve` (checked by `normalizeLabelResolution`). */
export const labelResolutionBodySchema = z
  .object({
    label: z.string().min(1).describe(`Required; trimmed, then cut to ${LABEL_MAX} characters.`),
    score: z.number().optional().describe("Clamped to 0..1; anything but a finite number is dropped."),
    note: z.string().optional().describe(`Trimmed, then cut to ${NOTE_MAX} characters.`),
  })
  .describe("The reviewer's verdict on the item.");

/** `POST /v1/labeling-queue/export-as-dataset` (checked by the route). */
export const labelingExportBodySchema = z
  .object({
    name: z
      .string()
      .min(1)
      .max(LABELING_EXPORT_NAME_MAX)
      .describe(`The new dataset's name: 1 to ${LABELING_EXPORT_NAME_MAX} characters after trim.`),
    reviewName: z
      .string()
      .min(1)
      .max(REVIEW_NAME_MAX)
      .optional()
      .describe("Export only the items enqueued under this review name; absent exports every resolved item."),
  })
  .describe("Export the resolved items of the queue as a dataset.");

/** `POST /v1/traces/:traceId/ask` (checked by `validateQuestion`). */
export const askCopilotBodySchema = z
  .object({
    question: z.string().min(1).describe(`Not blank, at most ${MAX_QUESTION_BYTES} bytes of UTF-8.`),
    spanId: z.string().optional().describe("The span the question is about; absent for the whole trace."),
  })
  .describe("A question about one trace.");

/** `POST /v1/traces/:traceId/ask/feedback` (checked by `normalizeAskFeedback`). */
export const askFeedbackBodySchema = z
  .object({
    turnId: z.string().min(1).max(TURN_ID_MAX).describe("The answer the feedback is about; trimmed."),
    label: z.enum(["up", "down"]),
    spanId: z.string().optional(),
    question: z.string().optional().describe("Cut to 2000 characters."),
  })
  .describe("A thumbs up or down on one copilot answer.");

/** `POST /v1/replay-sessions` (checked by the route). */
export const replaySessionBodySchema = z
  .object({ traceId: z.string().min(1) })
  .describe("The trace a replay was opened on.");

/** The answer of `POST /v1/replay-sessions`. */
export const replaySessionRecordedSchema = z.object({ recorded: z.literal(true) }).strict();

/** `POST /v1/runs` (checked by the route): a Claude Code or loopzero-sdk run, mapped to spans here. */
export const runIngestBodySchema = z
  .object({
    messages: z.array(z.record(z.string(), z.unknown())).describe("The run's SDKMessage events, in order."),
    result: z.record(z.string(), z.unknown()).optional().describe("The run's result message."),
    startTimeMs: z
      .number()
      .optional()
      .describe("Epoch milliseconds the first span starts at, in [0, now + 1 day]. Another type is ignored."),
  })
  .describe("A run to ingest as spans.");

/** `POST /v1/traces` with `content-type: application/json`: an OTLP ExportTraceServiceRequest. */
export const otlpTraceRequestSchema = z
  .object({
    resourceSpans: z.array(z.record(z.string(), z.unknown())).describe("OTLP ResourceSpans, as OTLP/JSON writes them."),
  })
  .passthrough()
  .describe(
    "An OTLP/HTTP ExportTraceServiceRequest. Send it as OTLP/JSON or as protobuf " +
      "(`application/x-protobuf`), optionally with `content-encoding: gzip`.",
  );

/** The answer of `POST /v1/traces` and `POST /v1/runs`: OTLP's ExportTracePartialSuccess. */
export const otlpExportResponseSchema = z
  .object({
    partialSuccess: z
      .object({
        rejectedSpans: z.number().int().nonnegative().optional().describe("Spans dropped for failing validation."),
        errorMessage: z.string().optional(),
      })
      .strict()
      .describe("Empty when every span was saved."),
  })
  .strict();

/** The answer of `GET /v1/monitors/:id/breach-window` (and its `/v1/guards` alias). */
export const monitorBreachWindowResponseSchema = z
  .object({
    breachCount: z.number().int().nonnegative().describe("Distinct traces in the window that breached the monitor."),
    evaluatedCount: z.number().int().nonnegative().describe("Distinct traces in the window with a verdict of its evaluator."),
    hasData: z.boolean().describe("False when the window held nothing to evaluate: absence, not a zero."),
    monitorExists: z.boolean().describe("False when no monitor with this id exists in the workspace."),
    guardExists: z.boolean().describe("Deprecated: the same as monitorExists."),
    windowSeconds: z.number().int().positive().describe("The window the counts cover, as asked."),
  })
  .strict();

/** The answer of `GET /v1/monitors/:id/breaches` (and its `/v1/guards` alias). */
export const monitorBreachesResponseSchema = z
  .object({ traceIds: z.array(z.string()).describe("Traces whose verdict breaches the monitor's threshold.") })
  .strict();

/** The answer of `GET /v1/health` and `GET /v1/healthz`. */
export const livenessResponseSchema = z.object({ status: z.literal("ok"), version: z.string() }).strict();

/** The answer of `GET /v1/health/ready` and `GET /v1/healthz/ready`: 200 when ready, 503 when not. */
export const readinessResponseSchema = z
  .object({
    status: z.enum(["ready", "not_ready"]),
    checks: z.object({ db: z.enum(["ok", "skipped", "fail"]) }).strict(),
  })
  .strict();

/** The answer of `GET /v1/version`: what is running. */
export const versionResponseSchema = z
  .object({
    name: z.literal("looptrace"),
    version: z.string(),
    git_sha: z.string(),
    built_at: z.string(),
    node: z.string(),
  })
  .strict();

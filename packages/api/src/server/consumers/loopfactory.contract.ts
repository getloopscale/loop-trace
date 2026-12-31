/**
 * What LoopFactory (getloopscale/loopfactory) calls on LoopTrace, copied from its `TRACE_ROUTES` in
 * `src/server/trace/contract.ts` at loopfactory `c9afde91` (#88, #117), and from the code that parses each answer
 * where that entry declares no reads. LoopFactory reaches LoopTrace through the
 * LoopScale Console, whose edge rewrites `/v1/lens/*` to `/v1/*`, so every path here is under `/v1`.
 *
 * `loopfactory.contract.test.ts` checks each entry against the document `/openapi.json` serves. A change that
 * fails it breaks LoopFactory: change LoopFactory first, then this file in the same release.
 */

export interface ConsumerRoute {
  readonly method: "GET" | "POST" | "PUT" | "DELETE";
  /** Under `/v1`, with `{name}` for a path parameter, as LoopFactory writes it. */
  readonly path: string;
  /** The fields LoopFactory reads from the answer: those of the object at `at` under `component`. */
  readonly reads?: {
    /** The status of the answer read, when the route documents more than one success (the first 2xx otherwise). */
    readonly status?: string;
    readonly component: string;
    readonly at: readonly string[];
    readonly fields: readonly string[];
    /** Fields LoopFactory reads that the document does not describe (checked nowhere here). */
    readonly undocumented?: readonly string[];
    /** Other objects of the same component LoopFactory reads, each at its own path. */
    readonly also?: readonly { readonly at: readonly string[]; readonly fields: readonly string[] }[];
  };
  /** The fields LoopFactory sends as the JSON body, which the route takes as `component`. */
  readonly sends?: {
    readonly component: string;
    readonly fields: readonly string[];
  };
}

/** What LoopFactory reads of the paired cost and latency of a comparison: printed beside the pass rate. */
const PAIRED_MEAN_FIELDS = ["baselineMean", "candidateMean", "difference", "ci95"] as const;

export const LOOPFACTORY_ROUTES = {
  /** OTLP JSON in; LoopFactory reads only the status. */
  ingest: { method: "POST", path: "/traces" },
  /**
   * Tags a trace after the pass (`tagTrace` in LoopFactory's `trace/export.ts`); LoopFactory reads only the status.
   * It sends `{tags: [...]}`, while this route reads one `tag` (`TraceTagBody`) and answers 400 without it, so no
   * `sends` is declared here until LoopFactory sends what the route takes.
   */
  tags: { method: "POST", path: "/traces/{traceId}/tags" },
  list: {
    method: "GET",
    path: "/traces",
    reads: {
      component: "TraceListResponse",
      at: ["traces"],
      fields: ["traceId", "sessionId", "startTimeUnixNano", "costUsd", "inputPreview", "outputPreview"],
    },
  },
  /** The span tree of one trace: LoopFactory reads the same fields of the root and of every node under it (#120). */
  detail: {
    method: "GET",
    path: "/traces/{traceId}",
    reads: {
      component: "TraceTreeNode",
      at: [],
      fields: ["name", "inputValue", "outputValue", "attributes", "children"],
      also: [{ at: ["children"], fields: ["name", "inputValue", "outputValue", "attributes", "children"] }],
    },
  },
  datasetEnsure: {
    method: "POST",
    path: "/datasets",
    reads: { component: "Dataset", at: [], fields: ["id", "version"] },
  },
  datasetDetail: {
    method: "GET",
    path: "/datasets/{datasetId}",
    reads: { component: "DatasetDetail", at: [], fields: ["id", "version", "items"] },
  },
  datasetItemAdd: {
    method: "POST",
    path: "/datasets/{datasetId}/items",
    reads: { component: "DatasetDetail", at: ["items"], fields: ["traceId", "split", "metadata"] },
  },
  /** Deletes the item of a case the evaluation suite no longer has; needs `observability:delete` on the key. */
  datasetItemDelete: {
    method: "DELETE",
    path: "/datasets/{datasetId}/items/{traceId}",
    reads: { component: "DatasetDetail", at: [], fields: ["id", "version", "items"] },
  },
  /** Called with `?datasetId=`, which the handler reads and the document does not list. */
  experimentRuns: {
    method: "GET",
    path: "/experiment-runs",
    reads: {
      component: "ExperimentRunsListResponse",
      at: ["runs"],
      fields: ["id", "name", "mode", "status", "datasetVersion"],
    },
  },
  experimentRunCreate: {
    method: "POST",
    path: "/experiment-runs",
    reads: { component: "ExperimentRun", at: [], fields: ["id", "status", "datasetVersion", "heldOut"] },
  },
  experimentRunItems: {
    method: "POST",
    path: "/experiment-runs/{runId}/items",
    reads: { component: "ExperimentRunItemsAcceptedResponse", at: [], fields: ["accepted"] },
  },
  experimentRunFinish: {
    method: "POST",
    path: "/experiment-runs/{runId}/finish",
    reads: { component: "ExperimentRun", at: [], fields: ["id", "status"] },
  },
  pairedComparison: {
    method: "GET",
    path: "/experiment-runs/paired-comparison",
    reads: {
      component: "ExperimentPairedComparisonResponse",
      at: ["metrics", "passRate"],
      fields: [
        "method",
        "n",
        "baselineMean",
        "candidateMean",
        "difference",
        "standardError",
        "ci95",
        "minimumDetectableEffect",
        "margin",
        "verdict",
      ],
      also: [
        { at: ["metrics", "costUsd"], fields: PAIRED_MEAN_FIELDS },
        { at: ["metrics", "latencyMs"], fields: PAIRED_MEAN_FIELDS },
      ],
    },
  },
  /** LoopFactory creates or puts back one evaluator per scorer; LoopTrace upserts it by name. */
  evaluator: {
    method: "POST",
    path: "/evaluators",
    reads: { component: "EvaluatorRecord", at: [], fields: ["id", "name", "kind", "enabled", "autoEnabled"] },
  },
  /** Every evaluator, read to find the native evaluators of past judges. */
  evaluators: {
    method: "GET",
    path: "/evaluators",
    reads: {
      component: "EvaluatorsListResponse",
      at: ["evaluators"],
      fields: ["id", "name", "kind", "enabled", "autoEnabled"],
    },
  },
  /** LoopFactory sends only `{autoEnabled: false}`, to stop a past judge's native evaluator from running on its own. */
  evaluatorUpdate: {
    method: "PUT",
    path: "/evaluators/{id}",
    sends: { component: "EvaluatorUpdateBody", fields: ["autoEnabled"] },
    reads: { component: "EvaluatorRecord", at: [], fields: ["id", "name", "kind", "enabled", "autoEnabled"] },
  },
  calibrate: {
    method: "POST",
    path: "/evaluators/{id}/calibrations",
    sends: {
      component: "CalibrationRequestBody",
      fields: ["from", "to", "groundTruth", "mapping", "judgeLabels", "truthResolution"],
    },
    reads: {
      component: "CalibrationRecord",
      at: [],
      fields: [
        "id",
        "evaluatorId",
        "judgeModel",
        "promptHash",
        "n",
        "abstained",
        "agreement",
        "kappa",
        "kappaStandardError",
        "falsePassRate",
        "abstentionRate",
        "truncated",
      ],
    },
  },
  /**
   * Runs a native evaluator once over the given traces, at most a batch of ids a call. Rate limited per workspace:
   * 429 with `Retry-After`. The route answers 202 with a job to poll; LoopFactory reads the job's counts from
   * `evaluatorRunJob` once it is done.
   */
  evaluatorRun: {
    method: "POST",
    path: "/evaluators/{id}/run",
    sends: { component: "EvaluatorRunRequestBody", fields: ["traceIds"] },
    reads: { status: "202", component: "EvaluatorRunJob", at: [], fields: ["id", "status"] },
  },
  /** The job a run answered with, polled until it ends (`runJobSchema` in LoopFactory): its status, counts and error. */
  evaluatorRunJob: {
    method: "GET",
    path: "/evaluator-run-jobs/{id}",
    reads: {
      component: "EvaluatorRunJob",
      at: [],
      fields: ["id", "status", "total", "scored", "skipped", "errors", "truncated", "errorMessage"],
    },
  },
  /**
   * Called with `from`, `to`, `label`, `limit` and `cursor` (#105); LoopFactory groups a judge's failures from it and
   * follows `nextCursor`.
   */
  evaluations: {
    method: "GET",
    path: "/evaluators/{id}/evaluations",
    reads: {
      component: "EvaluationsListResponse",
      at: ["evaluations"],
      fields: ["traceId", "spanId", "label", "score", "explanation", "judgeModel", "promptHash", "costUsd", "evaluatedAt"],
      also: [{ at: [], fields: ["nextCursor"] }],
    },
  },
  /**
   * A person's label of a pass as a `HUMAN` annotation on its root span; LoopFactory reads only the status.
   */
  annotate: {
    method: "POST",
    path: "/traces/{traceId}/annotations",
    sends: { component: "AnnotationBody", fields: ["spanId", "name", "annotatorKind", "label"] },
  },
  /**
   * Takes that annotation off again; needs `observability:delete` on the key. LoopFactory sends no body and the key
   * as the query parameters `name`, `spanId` and `annotatorKind`, and reads only the status (a 404 counts as gone).
   */
  annotationDelete: { method: "DELETE", path: "/traces/{traceId}/annotations" },
  /** The score series of every evaluator, called with `?range=`; LoopFactory picks its evaluator out of the answer. */
  scores: {
    method: "GET",
    path: "/metrics/scores",
    reads: {
      component: "ScoresResponse",
      at: ["scores"],
      fields: ["periodStart", "name", "sampleCount", "avgScore", "labels"],
      also: [{ at: [], fields: ["range"] }],
    },
  },
  createMonitor: {
    method: "POST",
    path: "/monitors",
    reads: { component: "CreatedMonitorRecord", at: [], fields: ["id"] },
  },
  listMonitors: {
    method: "GET",
    path: "/monitors",
    reads: { component: "GuardsListResponse", at: ["monitors"], fields: ["id"] },
  },
  /** Deletes the monitor of a watch that ended; needs `observability:delete`. LoopFactory reads only the status. */
  deleteMonitor: { method: "DELETE", path: "/monitors/{id}" },
  /**
   * The counts of a monitor over its last seconds, called with `?window=<seconds>`. LoopFactory parses the answer
   * strictly, so a field added here fails its read too.
   */
  breachWindow: {
    method: "GET",
    path: "/monitors/{id}/breach-window",
    reads: {
      component: "MonitorBreachWindowResponse",
      at: [],
      fields: ["breachCount", "evaluatedCount", "hasData", "guardExists", "monitorExists", "windowSeconds"],
    },
  },
  /** The traces that breach a monitor. LoopFactory parses the answer strictly. */
  breaches: {
    method: "GET",
    path: "/monitors/{id}/breaches",
    reads: { component: "MonitorBreachesResponse", at: [], fields: ["traceIds"] },
  },
  monitorDeliveries: {
    method: "GET",
    path: "/monitors/{id}/deliveries",
    reads: {
      component: "MonitorDeliveriesResponse",
      at: ["deliveries"],
      fields: ["id", "eventType", "status", "attempts", "lastResponseStatus", "lastError", "createdAt"],
    },
  },
  /** Read by LoopFactory's repository doctor, which takes a 2xx as ready and any other status as not ready. */
  ready: { method: "GET", path: "/health/ready" },
  /**
   * Read by LoopFactory's repository doctor (`factory/looptrace-health.ts`). It also tries `gitSha`, `sha`,
   * `buildTime` and `build_time`, which this route never sends, and so never reads `built_at`.
   */
  version: {
    method: "GET",
    path: "/version",
    reads: { component: "VersionResponse", at: [], fields: ["name", "version", "git_sha"] },
  },
} as const satisfies Record<string, ConsumerRoute>;

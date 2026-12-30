/**
 * What LoopFactory (getloopscale/loopfactory) calls on LoopTrace, copied from its `TRACE_ROUTES` in
 * `src/server/trace/contract.ts` at loopfactory `deea397e` (#88, #117). LoopFactory reaches LoopTrace through the
 * LoopScale Console, whose edge rewrites `/v1/lens/*` to `/v1/*`, so every path here is under `/v1`.
 *
 * `loopfactory.contract.test.ts` checks each entry against the document `/openapi.json` serves. A change that
 * fails it breaks LoopFactory: change LoopFactory first, then this file in the same release.
 */

export interface ConsumerRoute {
  readonly method: "GET" | "POST";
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
   * Runs a native evaluator once over the given traces: `{traceIds, limit?}` in (`EvaluatorRunRequestBody`). Rate
   * limited per workspace: 429 with `Retry-After`.
   */
  evaluatorRun: {
    method: "POST",
    path: "/evaluators/{id}/run",
    reads: {
      // The route answers 202 with a job to poll, and no path answers a result directly any more (#120).
      // LoopFactory takes either (`runAnswerSchema`); of the job it reads `id`, `status` and an optional
      // `result`, which LoopTrace's job does not carry.
      status: "202",
      component: "EvaluatorRunJob",
      at: [],
      fields: ["id", "status", "result"],
      undocumented: ["result"],
    },
  },
  /** The job a run answered with, polled until it ends (`runJobSchema` in LoopFactory). */
  evaluatorRunJob: {
    method: "GET",
    path: "/evaluator-run-jobs/{id}",
    reads: { component: "EvaluatorRunJob", at: [], fields: ["id", "status", "result"], undocumented: ["result"] },
  },
  /** Called with `from`, `to`, `label` and `cursor` (#105); LoopFactory groups a judge's failures from it. */
  evaluations: {
    method: "GET",
    path: "/evaluators/{id}/evaluations",
    reads: {
      component: "EvaluationsListResponse",
      at: ["evaluations"],
      fields: ["traceId", "spanId", "label", "score", "explanation", "judgeModel", "promptHash", "costUsd", "evaluatedAt"],
    },
  },
  createMonitor: {
    method: "POST",
    path: "/monitors",
    reads: { component: "CreatedMonitorRecord", at: [], fields: ["id"] },
  },
} as const satisfies Record<string, ConsumerRoute>;

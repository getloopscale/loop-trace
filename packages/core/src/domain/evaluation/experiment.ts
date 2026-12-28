import { z } from "zod";

/**
 * M64 — Experiments. A regression dataset (M44) is run against a **variant** (a model/prompt override)
 * through the M33 provider path; each row records the replayed output + usage + cost + **evaluator
 * scores** (reused M36 `Verdict`), and two+ runs are compared side-by-side. This module is the PURE
 * domain leaf (no DB, no I/O, no provider): the run/item schemas + the aggregate + the run-to-run
 * compare (deltas). The run orchestration lives in `experiment-engine.ts` (DIP-injected deps).
 */

/** A per-row evaluator score — the M36 `Verdict` plus the evaluator name that produced it. */
export const runScoreSchema = z
  .object({
    name: z.string(),
    score: z.number().optional(),
    label: z.string().optional(),
    explanation: z.string().optional(),
  })
  .strict();
export type RunScore = z.infer<typeof runScoreSchema>;

/**
 * The run config: an optional model override + optional system-prompt override applied per item. An
 * external run carries only `name`, the variant the caller ran outside LoopTrace.
 */
export const runVariantSchema = z
  .object({
    name: z.string().optional(),
    model: z.string().optional(),
    promptOverride: z.string().optional(),
  })
  .strict();
export type RunVariant = z.infer<typeof runVariantSchema>;

/** `running` is an external run that is still taking results; a provider run is never stored running. */
export const RUN_STATUSES = ["running", "completed", "partial", "failed"] as const;
export type RunStatus = (typeof RUN_STATUSES)[number];

/**
 * `provider`: LoopTrace calls the model once per item, synchronously, capped at MAX_RUN_ITEMS.
 * `external`: the caller runs each item (an agent outside LoopTrace) and posts the results.
 */
export const RUN_MODES = ["provider", "external"] as const;
export type RunMode = (typeof RUN_MODES)[number];

/** The held-out items a run drew: the same seed over the same dataset version draws the same items. */
export const runHeldOutSchema = z
  .object({
    seed: z.string(),
    count: z.number().int().positive(),
    itemTraceIds: z.array(z.string()),
  })
  .strict();
export type RunHeldOut = z.infer<typeof runHeldOutSchema>;

/** One run row: the replayed output + usage/cost + the evaluator scores (or an error state — no output). */
export const experimentRunItemSchema = z
  .object({
    datasetItemTraceId: z.string(),
    inputSnapshot: z.string().optional(),
    output: z.string().optional(),
    promptTokens: z.number(),
    completionTokens: z.number(),
    totalTokens: z.number(),
    costUsd: z.number().optional(),
    latencyMs: z.number(),
    model: z.string(),
    scores: z.array(runScoreSchema),
    error: z.string().optional(),
    /** The caller's own verdict (external mode). When absent, pass is derived from `scores`. */
    passed: z.boolean().optional(),
    /** The caller's own score (external mode). When absent, the mean of `scores` stands for it. */
    score: z.number().optional(),
  })
  .strict();
export type ExperimentRunItem = z.infer<typeof experimentRunItemSchema>;

/** One experiment run: dataset × variant, its rows, aggregates, and lifecycle. */
export const experimentRunSchema = z
  .object({
    id: z.string(),
    datasetId: z.string(),
    name: z.string(),
    mode: z.enum(RUN_MODES),
    variant: runVariantSchema,
    /** The dataset version the run used; absent on runs recorded before datasets had versions. */
    datasetVersion: z.number().int().positive().optional(),
    heldOut: runHeldOutSchema.optional(),
    status: z.enum(RUN_STATUSES),
    truncated: z.boolean(),
    itemCount: z.number(),
    passCount: z.number(),
    avgScore: z.number().optional(),
    totalCostUsd: z.number(),
    createdBy: z.string(),
    createdAt: z.string(),
    finishedAt: z.string().optional(),
    items: z.array(experimentRunItemSchema).optional(),
  })
  .strict();
export type ExperimentRun = z.infer<typeof experimentRunSchema>;

/** A run's computed aggregate (over its items). */
export interface RunAggregate {
  itemCount: number;
  passCount: number;
  avgScore: number | undefined;
  totalCostUsd: number;
  avgLatencyMs: number | undefined;
}

/** Threshold at/above which a row's mean score counts as "passing". */
const PASS_THRESHOLD = 0.5;

/** Mean of a row's numeric scores, or undefined when the row has no numeric score. */
function rowMeanScore(item: ExperimentRunItem): number | undefined {
  const nums = item.scores.map((s) => s.score).filter((v): v is number => typeof v === "number" && Number.isFinite(v));
  if (nums.length === 0) return undefined;
  return nums.reduce((a, b) => a + b, 0) / nums.length;
}

/** What one row says, whichever mode produced it: whether it passed and its score (when it has one). */
export interface ItemOutcome {
  passed: boolean;
  score: number | undefined;
}

/**
 * The outcome of one row. The caller's own `passed`/`score` win (external mode); otherwise the row
 * passes when the mean of its numeric scores is at least 0.5, and a row with no score does not pass.
 */
export function itemOutcome(item: ExperimentRunItem): ItemOutcome {
  const mean = rowMeanScore(item);
  const score = typeof item.score === "number" && Number.isFinite(item.score) ? item.score : mean;
  const passed = item.passed ?? (mean !== undefined && mean >= PASS_THRESHOLD);
  return { passed, score };
}

/**
 * Aggregate a run's items (M64 D1). PURE and TOTAL: never NaN/Infinity. A row passes as `itemOutcome`
 * says; `avgScore`/`avgLatencyMs` are means over the rows that HAVE that value (undefined when none);
 * `totalCostUsd` sums present costs (absent cost contributes 0).
 */
export function aggregateRun(items: ExperimentRunItem[]): RunAggregate {
  const outcomes = items.map(itemOutcome);
  const scores = outcomes.map((o) => o.score).filter((v): v is number => v !== undefined);
  const latencies = items.map((i) => i.latencyMs).filter((v) => Number.isFinite(v));
  const totalCostUsd = items.reduce((sum, i) => sum + (typeof i.costUsd === "number" && Number.isFinite(i.costUsd) ? i.costUsd : 0), 0);
  return {
    itemCount: items.length,
    passCount: outcomes.filter((o) => o.passed).length,
    avgScore: scores.length ? scores.reduce((a, b) => a + b, 0) / scores.length : undefined,
    totalCostUsd,
    avgLatencyMs: latencies.length ? latencies.reduce((a, b) => a + b, 0) / latencies.length : undefined,
  };
}

/** The signed run-to-run deltas (A minus B); a metric absent on either side yields a `null` delta. */
export interface RunCompareDeltas {
  passCountDelta: number;
  /** Pass-*rate* delta (passCount/itemCount, A minus B) — the DoD3 aggregate delta; 0-item runs contribute 0. */
  passRateDelta: number;
  avgScoreDelta: number | null;
  totalCostDelta: number;
  avgLatencyDelta: number | null;
}

/** A minus B, per metric; when a metric is undefined on either side its delta is `null` (never fabricated). */
function signedDelta(a: number | undefined, b: number | undefined): number | null {
  return typeof a === "number" && typeof b === "number" ? a - b : null;
}

/** A run's pass-rate (passing rows / rows), or 0 when the run has no items — never NaN. */
function passRate(a: RunAggregate): number {
  return a.itemCount > 0 ? a.passCount / a.itemCount : 0;
}

/** Compare two run aggregates (M64 D5). PURE. Counts + rate + cost are always present; score/latency may be null. */
export function compareRuns(a: RunAggregate, b: RunAggregate): RunCompareDeltas {
  return {
    passCountDelta: a.passCount - b.passCount,
    passRateDelta: passRate(a) - passRate(b),
    avgScoreDelta: signedDelta(a.avgScore, b.avgScore),
    totalCostDelta: a.totalCostUsd - b.totalCostUsd,
    avgLatencyDelta: signedDelta(a.avgLatencyMs, b.avgLatencyMs),
  };
}

/** How many results one `POST /v1/experiment-runs/:runId/items` may carry; a run takes any number of posts. */
export const EXTERNAL_RESULTS_PER_REQUEST = 500;
/** An external result's output is kept up to this many characters. */
export const EXTERNAL_OUTPUT_MAX = 256 * 1024;

/** One item's result, as the caller of an external run posts it. */
export const externalItemResultSchema = z
  .object({
    /** The dataset item this result is for (its `traceId`). */
    datasetItemTraceId: z.string().min(1).max(512),
    passed: z.boolean(),
    score: z.number().finite().optional(),
    costUsd: z.number().finite().nonnegative().optional(),
    latencyMs: z.number().int().nonnegative(),
    output: z.string().max(EXTERNAL_OUTPUT_MAX).optional(),
    model: z.string().max(256).optional(),
    promptTokens: z.number().int().nonnegative().optional(),
    completionTokens: z.number().int().nonnegative().optional(),
    totalTokens: z.number().int().nonnegative().optional(),
    /** Why the item could not be run; a run with errors finishes `partial` (or `failed` when all are). */
    error: z.string().max(8192).optional(),
  })
  .strict();
export type ExternalItemResult = z.infer<typeof externalItemResultSchema>;

export const externalItemResultsBodySchema = z
  .object({ items: z.array(externalItemResultSchema).min(1).max(EXTERNAL_RESULTS_PER_REQUEST) })
  .strict();

/** An external result as the row it is stored as. */
export function externalResultToItem(r: ExternalItemResult): ExperimentRunItem {
  const promptTokens = r.promptTokens ?? 0;
  const completionTokens = r.completionTokens ?? 0;
  return {
    datasetItemTraceId: r.datasetItemTraceId,
    ...(r.output !== undefined ? { output: r.output } : {}),
    promptTokens,
    completionTokens,
    totalTokens: r.totalTokens ?? promptTokens + completionTokens,
    ...(r.costUsd !== undefined ? { costUsd: r.costUsd } : {}),
    latencyMs: r.latencyMs,
    model: r.model ?? "",
    scores: [],
    ...(r.error !== undefined ? { error: r.error } : {}),
    passed: r.passed,
    ...(r.score !== undefined ? { score: r.score } : {}),
  };
}

/** The status a run ends in: every row errored is `failed`, some is `partial`, none is `completed`. */
export function finishedStatus(items: readonly ExperimentRunItem[]): RunStatus {
  const errored = items.filter((i) => i.error !== undefined).length;
  if (errored === 0) return "completed";
  return errored === items.length ? "failed" : "partial";
}

/** What a write to an external run came to. */
export type ExternalRunWrite =
  | { outcome: "ok"; run: ExperimentRun }
  | { outcome: "not_found" }
  | { outcome: "not_external" }
  | { outcome: "finished" }
  | { outcome: "unknown_items"; itemTraceIds: string[] };

/** The held-out part of a create-run body: how many held-out items to draw, and the seed. */
export const runHeldOutRequestSchema = z
  .object({
    count: z.number().int().positive(),
    seed: z.union([z.string().min(1).max(128), z.number().int().nonnegative()]),
  })
  .strict();

/** The body of `POST /v1/experiment-runs` (documented; the handler validates the same fields). */
export const experimentRunCreateBodySchema = z
  .object({
    datasetId: z.string().min(1),
    name: z.string().max(120).optional(),
    mode: z.enum(RUN_MODES).optional().describe("Defaults to `provider`."),
    variant: runVariantSchema.optional(),
    /** Refuse the run (409) unless the dataset is still at this version. */
    datasetVersion: z.number().int().positive().optional(),
    /** Run only `count` items of the `held_out` split, drawn by `seed`. */
    heldOut: runHeldOutRequestSchema.optional(),
  })
  .strict();

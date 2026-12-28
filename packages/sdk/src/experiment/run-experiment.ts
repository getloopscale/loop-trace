/**
 * #79: run an experiment from code. The caller's task runs once per dataset item (bounded concurrency);
 * each item's output, score, cost and latency is posted as an external run (#73); the run is finished and
 * compared item by item with a baseline run (`GET /v1/experiment-runs/paired-comparison`).
 *
 * Every item ends up in the run: a task (or a metric) that throws is stored as a failed item carrying the
 * error message, never dropped. With `tracing`, each item runs under a span that carries the run id and
 * the dataset item, so the item's trace is found from the experiment with the span-query
 * `attr:looptrace.experiment.run_id=<run id>`.
 */
import { context as otelContext, trace, SpanStatusCode, type Context, type Span, type Tracer } from "@opentelemetry/api";

import type { LoopTraceReadClient } from "../read/client.js";
import type {
  DatasetDetail,
  ExperimentRun,
  ExternalItemResult,
  PairedComparisonMargins,
  PairedComparisonResponse,
  TraceTree,
} from "../read/types.js";

/** The span attribute that names the experiment run an item span belongs to. */
export const EXPERIMENT_RUN_ATTRIBUTE = "looptrace.experiment.run_id";
/** The span attribute that names the dataset item (its trace id) an item span ran. */
export const EXPERIMENT_ITEM_ATTRIBUTE = "looptrace.experiment.dataset_item_trace_id";
/** The span attribute that names the variant an item span ran. */
export const EXPERIMENT_VARIANT_ATTRIBUTE = "looptrace.experiment.variant";

/** A metric or evaluator score at or above this passes, unless the metric says otherwise (the engine's own threshold). */
export const DEFAULT_PASS_THRESHOLD = 0.5;
const DEFAULT_CONCURRENCY = 4;
const DEFAULT_BATCH_SIZE = 100;
/** The engine's cap on one results post. */
const MAX_BATCH_SIZE = 500;
/** The engine keeps an output up to this many characters and an error up to 8192. */
const OUTPUT_MAX = 256 * 1024;
const ERROR_MAX = 8192;
const VARIANT_MAX = 120;

/** The client methods an experiment calls; a {@link LoopTraceReadClient} has them all. */
export type ExperimentClient = Pick<
  LoopTraceReadClient,
  | "listDatasets"
  | "getDataset"
  | "listEvaluators"
  | "runEvaluator"
  | "getTrace"
  | "getExperimentRun"
  | "listExperimentRuns"
  | "createExperimentRun"
  | "postExperimentRunItems"
  | "finishExperimentRun"
  | "pairedComparison"
>;

/** One dataset item, as the task and the metrics receive it. */
export type ExperimentItem = DatasetDetail["items"][number] & {
  /** The item's input (`inputSnapshot`), the text a task usually starts from. */
  input: string | undefined;
};

/** What a task may return instead of a bare output: the output plus what it cost. */
export interface TaskResult {
  /** The task's output. A value that is not a string is stored as its JSON. */
  output: unknown;
  costUsd?: number;
  model?: string;
  promptTokens?: number;
  completionTokens?: number;
  totalTokens?: number;
}

/** What the runner hands a task beside its item. */
export interface TaskContext {
  /** The item span (absent without `tracing`). Start the task's own spans under `context`. */
  span: Span | undefined;
  /** The OpenTelemetry context with the item span set: `tracer.startSpan(name, {}, ctx.context)`. */
  context: Context;
}

/** The function an experiment runs once per item. A thrown error fails that item only. */
export type ExperimentTask = (item: ExperimentItem, ctx: TaskContext) => Promise<string | TaskResult>;

/** A metric's answer: a bare score, or a score with the metric's own verdict. */
export type MetricValue = number | { score: number; passed?: boolean };

/** A function that scores one item's output. */
export interface ExperimentMetric {
  name: string;
  score(args: { item: ExperimentItem; output: unknown }): MetricValue | Promise<MetricValue>;
  /** A bare score at or above this passes. Defaults to {@link DEFAULT_PASS_THRESHOLD}. */
  threshold?: number;
}

/** The baseline the run is compared with: a run id, or the latest finished run of a named variant. */
export type ExperimentBaseline = { runId: string } | { variant: string };

/** The tracing an experiment uses: the `initLoopTrace` handle fits. */
export interface ExperimentTracing {
  tracer: Tracer;
  /** Export buffered spans. Required when `evaluators` is given, since they score the stored spans. */
  flush?: () => Promise<void>;
}

export interface RunExperimentOptions {
  /** The dataset by name; `version` refuses the run unless the dataset is still at it. */
  dataset: { name: string; version?: number };
  /** The variant this run is (the name the comparison shows). */
  variant: string;
  /** The run's name. Defaults to the variant. */
  name?: string;
  task: ExperimentTask;
  metrics?: ExperimentMetric[];
  /** Names of the workspace's evaluators to score each item's trace with (needs `tracing` with `flush`). */
  evaluators?: string[];
  /** How many items run at once. Defaults to 4. */
  concurrency?: number;
  baseline?: ExperimentBaseline;
  /** Non-inferiority margins for the comparison. */
  margins?: PairedComparisonMargins;
  /** Run only `count` held-out items, drawn by `seed`. */
  heldOut?: { count: number; seed: string | number };
  tracing?: ExperimentTracing;
  /** Results per post, 1 to 500. Defaults to 100. */
  batchSize?: number;
}

/** One named score of an item. */
export interface ItemScore {
  name: string;
  score: number;
  passed: boolean;
}

/** What one item came to, as the runner posted it, plus its trace. */
export interface ExperimentItemOutcome {
  datasetItemTraceId: string;
  /** The trace the item ran under (absent without `tracing`). */
  traceId?: string;
  output?: string;
  passed: boolean;
  score?: number;
  scores: ItemScore[];
  costUsd?: number;
  latencyMs: number;
  error?: string;
}

export interface ExperimentResult {
  /** The finished run. */
  run: ExperimentRun;
  items: ExperimentItemOutcome[];
  /** The paired comparison with the baseline (absent when no baseline was asked for). */
  comparison?: PairedComparisonResponse;
}

/** A refusal of the runner itself, before or around the engine's own answers. */
export class ExperimentError extends Error {
  readonly code: "INVALID_OPTIONS" | "DATASET_NOT_FOUND" | "EVALUATOR_NOT_FOUND" | "BASELINE_NOT_FOUND";

  constructor(code: ExperimentError["code"], message: string) {
    super(message);
    this.name = "ExperimentError";
    this.code = code;
    Object.setPrototypeOf(this, ExperimentError.prototype);
  }
}

function messageOf(err: unknown): string {
  const text = err instanceof Error ? err.message : String(err);
  return (text.length > 0 ? text : "the task failed with no message").slice(0, ERROR_MAX);
}

function validated(options: RunExperimentOptions): { concurrency: number; batchSize: number; variant: string } {
  const variant = options.variant.trim();
  if (variant.length === 0 || variant.length > VARIANT_MAX) {
    throw new ExperimentError("INVALID_OPTIONS", `variant is 1 to ${VARIANT_MAX} characters`);
  }
  const concurrency = options.concurrency ?? DEFAULT_CONCURRENCY;
  if (!Number.isSafeInteger(concurrency) || concurrency < 1) {
    throw new ExperimentError("INVALID_OPTIONS", `concurrency is a whole number of at least 1, not ${concurrency}`);
  }
  const batchSize = options.batchSize ?? DEFAULT_BATCH_SIZE;
  if (!Number.isSafeInteger(batchSize) || batchSize < 1 || batchSize > MAX_BATCH_SIZE) {
    throw new ExperimentError("INVALID_OPTIONS", `batchSize is 1 to ${MAX_BATCH_SIZE}, not ${batchSize}`);
  }
  if ((options.evaluators ?? []).length > 0 && options.tracing?.flush === undefined) {
    throw new ExperimentError("INVALID_OPTIONS", "evaluators score the item's spans, so they need tracing with flush");
  }
  return { concurrency, batchSize, variant };
}

async function datasetByName(client: ExperimentClient, name: string): Promise<DatasetDetail> {
  const { datasets } = await client.listDatasets();
  const found = datasets.find((d) => d.name === name);
  if (found === undefined) throw new ExperimentError("DATASET_NOT_FOUND", `no dataset is named "${name}"`);
  return client.getDataset(found.id);
}

async function evaluatorIds(client: ExperimentClient, names: readonly string[]): Promise<Map<string, string>> {
  if (names.length === 0) return new Map();
  const { evaluators } = await client.listEvaluators();
  const ids = new Map<string, string>();
  for (const name of names) {
    const found = evaluators.find((e) => e.name === name);
    if (found === undefined) throw new ExperimentError("EVALUATOR_NOT_FOUND", `no evaluator is named "${name}"`);
    ids.set(name, found.id);
  }
  return ids;
}

/** The baseline's run id: the given one (checked to exist), or the newest finished run of the variant. */
async function baselineRunId(
  client: ExperimentClient,
  baseline: ExperimentBaseline,
  dataset: DatasetDetail,
  version: number,
): Promise<string> {
  if ("runId" in baseline) return (await client.getExperimentRun(baseline.runId)).id;
  const { runs } = await client.listExperimentRuns({ datasetId: dataset.id });
  const candidates = runs
    .filter((r) => r.variant.name === baseline.variant && r.datasetVersion === version && r.status !== "running")
    .sort((a, b) => b.createdAt.localeCompare(a.createdAt));
  const newest = candidates[0];
  if (newest === undefined) {
    throw new ExperimentError(
      "BASELINE_NOT_FOUND",
      `no finished run of variant "${baseline.variant}" over dataset "${dataset.name}" version ${version}`,
    );
  }
  return newest.id;
}

/** Run `work` over `items` with at most `limit` in flight, keeping the input order in the answer. */
async function mapPool<T, R>(items: readonly T[], limit: number, work: (item: T) => Promise<R>): Promise<R[]> {
  const out = new Array<R>(items.length);
  let next = 0;
  const lane = async (): Promise<void> => {
    while (next < items.length) {
      const index = next;
      next += 1;
      out[index] = await work(items[index] as T);
    }
  };
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, lane));
  return out;
}

function asTaskResult(raw: string | TaskResult): TaskResult {
  return typeof raw === "string" ? { output: raw } : raw;
}

function outputText(output: unknown): string | undefined {
  if (output === undefined) return undefined;
  const text = typeof output === "string" ? output : JSON.stringify(output);
  return text === undefined ? undefined : text.slice(0, OUTPUT_MAX);
}

function metricScore(metric: ExperimentMetric, value: MetricValue): ItemScore {
  const score = typeof value === "number" ? value : value.score;
  if (!Number.isFinite(score)) throw new Error(`metric ${metric.name} returned a score that is not a finite number`);
  const passed = typeof value === "object" && value.passed !== undefined ? value.passed : score >= (metric.threshold ?? DEFAULT_PASS_THRESHOLD);
  return { name: metric.name, score, passed };
}

/** What running one item gave, before any evaluator scored its trace. */
interface ItemRun {
  outcome: ExperimentItemOutcome;
  result?: TaskResult;
}

async function runItem(
  item: ExperimentItem,
  options: RunExperimentOptions,
  runId: string,
  variant: string,
): Promise<ItemRun> {
  const tracer = options.tracing?.tracer;
  const span = tracer?.startSpan("experiment.item", {
    attributes: {
      [EXPERIMENT_RUN_ATTRIBUTE]: runId,
      [EXPERIMENT_ITEM_ATTRIBUTE]: item.traceId,
      [EXPERIMENT_VARIANT_ATTRIBUTE]: variant,
    },
  });
  const ctx = span !== undefined ? trace.setSpan(otelContext.active(), span) : otelContext.active();
  const traceId = span?.spanContext().traceId;
  const base = { datasetItemTraceId: item.traceId, ...(traceId !== undefined ? { traceId } : {}), scores: [] };
  const started = performance.now();
  let result: TaskResult;
  try {
    result = asTaskResult(await otelContext.with(ctx, () => options.task(item, { span, context: ctx })));
  } catch (err) {
    const error = messageOf(err);
    span?.recordException(err instanceof Error ? err : new Error(error));
    span?.setStatus({ code: SpanStatusCode.ERROR, message: error });
    span?.end();
    return { outcome: { ...base, passed: false, latencyMs: Math.round(performance.now() - started), error } };
  }
  const latencyMs = Math.round(performance.now() - started);
  span?.end();

  const output = outputText(result.output);
  const shared = {
    ...base,
    ...(output !== undefined ? { output } : {}),
    ...(result.costUsd !== undefined ? { costUsd: result.costUsd } : {}),
    latencyMs,
  };
  const scores: ItemScore[] = [];
  for (const metric of options.metrics ?? []) {
    try {
      scores.push(metricScore(metric, await metric.score({ item, output: result.output })));
    } catch (err) {
      return { outcome: { ...shared, passed: false, error: `metric ${metric.name} failed: ${messageOf(err)}` }, result };
    }
  }
  return { outcome: { ...shared, scores, passed: true }, result };
}

/** The root span's verdict of each evaluator, as the engine stored it on the item's trace. */
async function evaluatorScores(
  client: ExperimentClient,
  runs: ItemRun[],
  ids: Map<string, string>,
): Promise<void> {
  const scored = runs.filter((r) => r.outcome.error === undefined && r.outcome.traceId !== undefined);
  const traceIds = scored.map((r) => r.outcome.traceId as string);
  if (traceIds.length === 0) return;
  for (const id of ids.values()) await client.runEvaluator(id, { traceIds });
  for (const run of scored) {
    const tree: TraceTree = await client.getTrace(run.outcome.traceId as string);
    for (const name of ids.keys()) {
      const verdict = (tree.evaluations ?? []).find((e) => e.name === name);
      if (verdict?.score === undefined) {
        run.outcome.passed = false;
        run.outcome.error = `evaluator ${name} wrote no score for trace ${run.outcome.traceId}`;
        break;
      }
      run.outcome.scores.push({ name, score: verdict.score, passed: verdict.score >= DEFAULT_PASS_THRESHOLD });
    }
  }
}

/** Settle each item's verdict and score from its named scores: every score passes, and their mean. */
function settle(outcome: ExperimentItemOutcome): void {
  if (outcome.error !== undefined) {
    outcome.passed = false;
    return;
  }
  outcome.passed = outcome.scores.every((s) => s.passed);
  if (outcome.scores.length > 0) {
    outcome.score = outcome.scores.reduce((sum, s) => sum + s.score, 0) / outcome.scores.length;
  }
}

function toResult(run: ItemRun): ExternalItemResult {
  const o = run.outcome;
  const r = run.result;
  return {
    datasetItemTraceId: o.datasetItemTraceId,
    passed: o.passed,
    latencyMs: o.latencyMs,
    ...(o.score !== undefined ? { score: o.score } : {}),
    ...(o.costUsd !== undefined ? { costUsd: o.costUsd } : {}),
    ...(o.output !== undefined ? { output: o.output } : {}),
    ...(r?.model !== undefined ? { model: r.model } : {}),
    ...(r?.promptTokens !== undefined ? { promptTokens: r.promptTokens } : {}),
    ...(r?.completionTokens !== undefined ? { completionTokens: r.completionTokens } : {}),
    ...(r?.totalTokens !== undefined ? { totalTokens: r.totalTokens } : {}),
    ...(o.error !== undefined ? { error: o.error } : {}),
  };
}

/**
 * Run `options.task` over every item of the dataset (or its held-out draw), post the results as an
 * external run, finish it and compare it with the baseline. Refusals of the engine surface as
 * `LoopTraceApiError` (a dataset that moved past `version` is `DATASET_VERSION_CONFLICT`, before any
 * task runs); refusals of the runner as {@link ExperimentError}.
 */
export async function runExperiment(client: ExperimentClient, options: RunExperimentOptions): Promise<ExperimentResult> {
  const { concurrency, batchSize, variant } = validated(options);
  const dataset = await datasetByName(client, options.dataset.name);
  const version = options.dataset.version ?? dataset.version;
  const evaluators = await evaluatorIds(client, options.evaluators ?? []);
  const baseline = options.baseline !== undefined ? await baselineRunId(client, options.baseline, dataset, version) : undefined;

  const run = await client.createExperimentRun({
    datasetId: dataset.id,
    name: options.name ?? variant,
    mode: "external",
    variant: { name: variant },
    datasetVersion: version,
    ...(options.heldOut !== undefined ? { heldOut: options.heldOut } : {}),
  });
  const drawn = run.heldOut !== undefined ? new Set(run.heldOut.itemTraceIds) : undefined;
  const items: ExperimentItem[] = dataset.items
    .filter((it) => drawn === undefined || drawn.has(it.traceId))
    .map((it) => ({ ...it, input: it.inputSnapshot }));

  const runs = await mapPool(items, concurrency, (item) => runItem(item, options, run.id, variant));
  // The item traces are stored before anything reads them: the evaluators below, or the caller.
  await options.tracing?.flush?.();
  if (evaluators.size > 0) await evaluatorScores(client, runs, evaluators);
  runs.forEach((r) => settle(r.outcome));

  for (let i = 0; i < runs.length; i += batchSize) {
    await client.postExperimentRunItems(run.id, { items: runs.slice(i, i + batchSize).map(toResult) });
  }
  const finished = await client.finishExperimentRun(run.id);
  const comparison =
    baseline !== undefined
      ? await client.pairedComparison({
          baseline,
          candidate: run.id,
          ...(options.margins !== undefined ? { margins: options.margins } : {}),
        })
      : undefined;
  return { run: finished, items: runs.map((r) => r.outcome), ...(comparison !== undefined ? { comparison } : {}) };
}

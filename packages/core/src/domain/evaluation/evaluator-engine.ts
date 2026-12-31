/**
 * M36 — the run engine (D5): runs an evaluator over a bounded selection of traces,
 * OFF the ingest hot path, and writes one verdict per matched span into the existing
 * `span_evaluations` store (D2). Reads spans via {@link SpanRepository} (no new span
 * loading — reuses `getTraceTree`, which gives spans + children for kind derivation);
 * writes via {@link EvaluatorRepository}; calls the injected {@link JudgeClient} for
 * `llm_judge` evaluators (null → judge disabled → fail-closed error per span).
 */
import {
  evaluateRule,
  spanMatchesPredicate,
  type Evaluator,
  type RunResult,
  type Verdict,
} from "./evaluator.js";
import type { EvaluatorRecord, EvaluatorRepository } from "./evaluator-repository.js";
import type { JudgeClient } from "./llm-judge.js";
import { JudgeError } from "./llm-judge.js";
import { scoreDecision, type EvaluatorDecisions } from "./decisions.js";
import { resolveJudge, type EvaluatorJudges } from "./judge-endpoint.js";
import { DEFAULT_METRIC_THRESHOLD, evaluateMetric, metricDefinition, readsReference, type MetricOutcome } from "./metric-catalog.js";
import { metricInputs } from "./metric-inputs.js";
import { promptHash } from "./prompt-hash.js";
import { matchesFilter, splitFilter, type TraceAttributeSelection } from "./trace-filter.js";
import { DEFAULT_WORKSPACE_ID } from "../principal.js";
import type { Span } from "../observability/span.js";
import type { SpanRepository, TraceTreeNode } from "../observability/span-repository.js";

export interface EngineDeps {
  evaluatorRepo: EvaluatorRepository;
  spanRepo: SpanRepository;
  /** null = judge not configured → `llm_judge` evaluators fail closed (EC of Q3). */
  judge: JudgeClient | null;
  /**
   * The judges of evaluators that name their own endpoint. Absent: such an evaluator fails closed
   * per span with the reason, and evaluators without an endpoint use `judge` as before.
   */
  judges?: EvaluatorJudges;
  /**
   * Where a `metric` evaluator reads its reference (#77). Absent: a metric that reads one fails
   * closed per span with the reason, and the others score as usual.
   */
  references?: MetricReferenceSource;
  /**
   * The Decisions API clients of `decisions` evaluators. Absent: the server has no Decisions API
   * configured, and such an evaluator fails closed per span with the reason.
   */
  decisions?: EvaluatorDecisions;
  /**
   * Where a run asks which traces satisfy the span attribute clauses of an evaluator's filter
   * (#123). Absent: a run over an evaluator with such a clause fails, rather than judging traces
   * the filter does not select.
   */
  traceSelection?: TraceAttributeSelection;
  /** Per-backfill trace cap (D7). */
  backfillMax: number;
}

/** Raised when a run needs the span attribute selection and the engine was built without one. */
export class TraceSelectionUnavailableError extends Error {
  constructor(evaluator: string) {
    super(`evaluator "${evaluator}" filters on a span attribute, and this server has no trace selection wired`);
    this.name = "TraceSelectionUnavailableError";
  }
}

/**
 * The model an evaluator's judge calls, or null when it calls none or the server does not know it:
 * a decisions evaluator's model, an `llm_judge` or LLM metric's own model with an endpoint, the
 * server judge's model otherwise. A verdict and a calibration record it.
 */
export function judgeModelOf(ev: Evaluator, judges: EvaluatorJudges | undefined): string | null {
  if (ev.kind === "decisions") return ev.config.model;
  if (ev.kind === "rule") return null;
  if (ev.kind === "metric" && metricDefinition(ev.config.metric)?.method !== "llm") return null;
  const target = { prompt: "", model: ev.config.model ?? "", endpoint: ev.config.endpoint };
  if (judges !== undefined) return judges.modelFor(target);
  return ev.config.endpoint !== undefined ? target.model : null;
}

/** The verdict as stored: with the judge's model when there is one. */
function withJudgeModel(verdict: Verdict, model: string | null): Verdict {
  return model !== null ? { ...verdict, judgeModel: model } : verdict;
}

/** The reference a metric reads: the `expected` of a dataset item whose source is the trace. */
export interface MetricReferenceSource {
  /**
   * The `expected` of the newest item in the workspace whose source is the trace, in `datasetId`
   * only when it is given, or undefined when there is no such item or it has no `expected`.
   */
  expectedFor(workspaceId: string, traceId: string, datasetId?: string): Promise<unknown>;
}

export interface RunOptions {
  traceIds?: string[];
  limit?: number;
}

interface FlatSpan {
  span: Span;
  hasChildren: boolean;
  /** The span with its subtree, which a metric reads its tool calls and contexts from. */
  node: TraceTreeNode;
}

/** Flatten a trace tree into spans + a hasChildren flag (for kind derivation). */
function flatten(node: TraceTreeNode, out: FlatSpan[]): void {
  const { children, ...rest } = node;
  out.push({ span: rest as Span, hasChildren: children.length > 0, node });
  for (const c of children) flatten(c, out);
}

/** The text a judge evaluates for a span (input + output, may be empty). */
function spanIO(span: Span): string {
  return [span.inputValue ?? "", span.outputValue ?? ""].join("\n").trim();
}

/**
 * Bounded-concurrency async map: runs `fn` over `items` with at most `concurrency` in
 * flight. A big `llm_judge` run no longer serializes one provider round-trip at a time,
 * yet stays bounded so it never hammers the provider (or its rate limits) with an
 * unbounded `Promise.all`. `fn` records its own per-item errors (fail-open) and must not
 * throw. Node's single-threaded loop makes the shared-`result` mutations inside `fn` safe.
 */
/**
 * Bounded-concurrency map (M133). Exported for M134 (EC-2): the auto-eval daemon
 * lives in `packages/api` and must reuse this rather than introduce a second
 * concurrency mechanism — two independent caps would silently multiply.
 */
export async function mapPool<T>(
  items: T[],
  concurrency: number,
  fn: (item: T) => Promise<void>,
): Promise<void> {
  const n = items.length;
  if (n === 0) return;
  const workers = Math.max(1, Math.min(concurrency, n));
  let next = 0;
  const worker = async (): Promise<void> => {
    while (next < n) {
      const i = next++;
      await fn(items[i]!);
    }
  };
  await Promise.all(Array.from({ length: workers }, () => worker()));
}

/**
 * Default judge fan-out concurrency for one run — bounded so the `llm_judge` scoring
 * neither serializes (the old per-span `await`, which timed out big runs) nor floods the
 * provider. Tunable per call via {@link RunHooks.concurrency}.
 */
export const RUN_CONCURRENCY = 6;

/** Optional run hooks: progress reporting (async jobs) + a concurrency override. */
export interface RunHooks {
  /** Invoked after each span is scored, with the running result (drives async-job progress). */
  onProgress?: (result: RunResult) => void;
  /** Max in-flight judge calls (defaults to {@link RUN_CONCURRENCY}); rule runs are always serial. */
  concurrency?: number;
}

/**
 * Run one evaluator over the selected traces. Disabled evaluator → no-op. The trace
 * set is bounded by `backfillMax` (D7); `truncated` is set when the cap is hit. Scoring
 * is done in two phases: (A) collect the target spans, then (B) score them with bounded
 * concurrency — so an `llm_judge` run of N spans is ~N/concurrency provider round-trips
 * of wall-clock, not N serial ones (the old design timed out big runs). `hooks.onProgress`
 * fires after each span so an async job can surface `scored/total`.
 */
export async function runEvaluator(
  ev: EvaluatorRecord,
  opts: RunOptions,
  workspaceId: string = DEFAULT_WORKSPACE_ID,
  deps: EngineDeps,
  hooks: RunHooks = {},
): Promise<RunResult> {
  const result: RunResult = {
    evaluator: ev.name,
    total: 0,
    written: 0,
    skipped: 0,
    truncated: false,
    errors: [],
  };
  if (!ev.enabled) return result;

  // The evaluator's filter decides which traces it judges, on a run as on ingest (#123). Its span
  // attribute clauses are asked of the store; its column clauses are decided over each trace's
  // spans below.
  const { columns, attributes } = splitFilter(((ev as { filter?: unknown[] }).filter ?? []) as unknown[]);
  const selection = attributes.length > 0 ? deps.traceSelection : undefined;
  if (attributes.length > 0 && selection === undefined) throw new TraceSelectionUnavailableError(ev.name);

  // Resolve the trace id set (bounded by the cap, D7).
  const cap = Math.min(opts.limit ?? deps.backfillMax, deps.backfillMax);
  let traceIds: string[];
  if (opts.traceIds) {
    traceIds = opts.traceIds.slice(0, cap);
    result.truncated = opts.traceIds.length > cap;
    if (selection !== undefined) traceIds = await selection.tracesSatisfying(workspaceId, attributes, traceIds);
  } else {
    // Fetch cap+1 so "exactly cap traces" is NOT a false-positive truncation (EC-10):
    // truncated iff strictly MORE than cap exist; then process only the first cap. With span
    // attribute clauses the store lists only the traces they select, so the cap counts those.
    const all =
      selection !== undefined
        ? await selection.newestTracesSatisfying(workspaceId, attributes, cap + 1)
        : (await deps.spanRepo.listTraces({ limit: cap + 1 }, workspaceId)).traces.map((t) => t.traceId);
    result.truncated = all.length > cap;
    traceIds = all.slice(0, cap);
  }

  // Phase A — collect the target spans across all traces (cheap DB reads, kept serial).
  const targets: FlatSpan[] = [];
  for (const traceId of traceIds) {
    const tree = await deps.spanRepo.getTraceTree(traceId, workspaceId);
    if (tree == null) continue;
    const flat: FlatSpan[] = [];
    flatten(tree, flat);
    if (columns.length > 0 && !matchesFilter(flat.map((f) => f.span), columns)) continue;
    // Target selector (D3): empty target → the root span only; else span-query filter.
    const selected =
      ev.target.trim() === ""
        ? [flat[0]!] // root (tree root is first)
        : flat.filter((f) => spanMatchesPredicate(ev.target, f.span, f.hasChildren));
    for (const t of selected) targets.push(t);
  }
  result.total = targets.length;

  // Phase B — score with bounded concurrency (rule = serial/CPU; llm_judge = pooled I/O).
  const calls =
    ev.kind === "llm_judge" ||
    ev.kind === "decisions" ||
    (ev.kind === "metric" && metricDefinition(ev.config.metric)?.method === "llm");
  const concurrency = calls ? hooks.concurrency ?? RUN_CONCURRENCY : 1;
  const judgeModel = judgeModelOf(ev, deps.judges);
  await mapPool(targets, concurrency, async ({ span, hasChildren, node }) => {
    if (ev.kind === "metric" || ev.kind === "decisions") {
      // A failed reference read is that span's error, like a judge failure: the run goes on.
      const score = ev.kind === "metric" ? scoreMetric(ev, node, workspaceId, deps) : scoreDecision(ev.config, node, deps.decisions, workspaceId);
      const outcome = await score.catch(
        (err: unknown): MetricOutcome => ({ kind: "error", reason: err instanceof Error ? err.message : String(err) }),
      );
      if (outcome.kind === "verdict") {
        await deps.evaluatorRepo.writeVerdict(workspaceId, span, ev.name, withJudgeModel(outcome.verdict, judgeModel));
        result.written += 1;
      } else if (outcome.kind === "skipped") {
        result.skipped += 1;
      } else {
        result.errors.push({ spanId: span.spanId, reason: outcome.reason });
      }
    } else if (ev.kind === "rule") {
      const verdict = evaluateRule(ev, span, hasChildren);
      await deps.evaluatorRepo.writeVerdict(workspaceId, span, ev.name, verdict);
      result.written += 1;
    } else {
      const judge = resolveJudge(deps.judge, deps.judges, ev.config, workspaceId);
      const io = spanIO(span);
      if (typeof judge === "string") {
        // Fail closed: no judge for this evaluator (none configured, or its endpoint is refused).
        result.errors.push({ spanId: span.spanId, reason: judge });
      } else if (io === "") {
        result.skipped += 1; // EC-8: nothing to judge
      } else {
        try {
          const judged = await judge.judge(ev.config.prompt, io);
          const verdict = withJudgeModel({ ...judged, promptHash: promptHash(ev.config.prompt) }, judgeModel);
          await deps.evaluatorRepo.writeVerdict(workspaceId, span, ev.name, verdict);
          result.written += 1;
        } catch (err) {
          // Fail-closed: record the error, write NO verdict, continue the run.
          const reason = err instanceof JudgeError ? err.message : String(err);
          result.errors.push({ spanId: span.spanId, reason });
        }
      }
    }
    hooks.onProgress?.(result);
  });

  return result;
}

/**
 * Score one target span with a `metric` evaluator. The stored version must be the catalog's, the
 * reference is read only for a metric that needs one, and an LLM metric goes to the evaluator's
 * judge exactly as an `llm_judge` does. Rejects only when the reference read fails.
 */
async function scoreMetric(
  ev: Extract<Evaluator, { kind: "metric" }>,
  node: TraceTreeNode,
  workspaceId: string,
  deps: EngineDeps,
): Promise<MetricOutcome> {
  const config = ev.config;
  const def = metricDefinition(config.metric);
  if (def === undefined) return { kind: "error", reason: `metric ${config.metric} is not in the catalog` };
  if (def.version !== config.version) {
    return {
      kind: "error",
      reason: `metric ${def.name} version ${config.version} is not in the catalog, which has version ${def.version}`,
    };
  }
  let expected: unknown;
  if (readsReference(def)) {
    if (deps.references === undefined) return { kind: "error", reason: "dataset references are not available on this server" };
    expected = await deps.references.expectedFor(workspaceId, node.traceId, config.datasetId);
    if (expected === undefined) {
      return { kind: "skipped", reason: `${def.name} reads a reference, and the trace is the source of no dataset item with expected` };
    }
  }
  const read = metricInputs(node, expected);
  if ("error" in read) return { kind: "error", reason: read.error };
  const judge =
    def.method === "llm"
      ? resolveJudge(deps.judge, deps.judges, { prompt: def.prompt ?? "", model: config.model ?? "", endpoint: config.endpoint }, workspaceId)
      : null;
  return evaluateMetric(def, read.inputs, {
    judge,
    threshold: config.threshold ?? DEFAULT_METRIC_THRESHOLD,
    passLabel: ev.passLabel ?? "pass",
    failLabel: ev.failLabel ?? "fail",
  });
}

/** Run every ENABLED evaluator over recent traces (the opt-in periodic sweep, D5). */
export async function runSweep(
  workspaceId: string = DEFAULT_WORKSPACE_ID,
  deps: EngineDeps,
): Promise<RunResult[]> {
  const evaluators = await deps.evaluatorRepo.listEvaluators(workspaceId);
  const results: RunResult[] = [];
  for (const ev of evaluators) {
    if (!ev.enabled) continue;
    results.push(await runEvaluator(ev, {}, workspaceId, deps));
  }
  return results;
}

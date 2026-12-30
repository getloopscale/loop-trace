/**
 * M36 — Online evaluators (compute/write path). An evaluator produces a {@link Verdict}
 * for a span and the engine writes it into the existing `span_evaluations` store
 * (M26 read-path lights up automatically). Two kinds behind a seam:
 *  - `rule` — a deterministic predicate reusing the M30 span-query DSL (no new DSL, D3).
 *  - `llm_judge` — a configurable OpenAI-compatible judge (see `llm-judge.ts`, D4).
 *  - `metric` — a named metric of the built-in catalog (see `metric-catalog.ts`, #77).
 *  - `decisions`: a choice question for OpenAI's Decisions API (see `decisions.ts`).
 *
 * This module owns the PURE pieces (types, schemas, `evaluateRule`, `evaluateMonitor`,
 * `validatePredicate`); the run engine (`evaluator-engine.ts`) and the judge client
 * (`llm-judge.ts`) compose them. Per `rules/architecture.md`, the domain depends on
 * nothing outward.
 */
import { z } from "zod";

import { decisionsConfigSchema } from "./decisions-config.js";
import { judgeEndpointSchema } from "./judge-endpoint-schema.js";
import { metricConfigSchema } from "./metric-catalog.js";
import { parseSpanQuery, type SpanClause } from "../observability/span-query.js";
import type { Span } from "../observability/span.js";
import { MONITOR_SEVERITIES, parseWebhookSecret } from "./monitor-webhook.js";

import { ABSTAIN_LABEL, type JudgeClient, type Verdict } from "./verdict.js";

export { ABSTAIN_LABEL, type JudgeClient, type Verdict };

/**
 * The evaluator seam (grill Q1). `metric` names a metric of the built-in catalog (#77); `decisions`
 * asks OpenAI's Decisions API a choice question about the span.
 */
export const EVALUATOR_KINDS = ["rule", "llm_judge", "metric", "decisions"] as const;
export type EvaluatorKind = (typeof EVALUATOR_KINDS)[number];

/** Monitor threshold operators (grill Q4). */
export const MONITOR_OPERATORS = [
  "lt",
  "lte",
  "gt",
  "gte",
  "eq",
  "label_eq",
] as const;
export type MonitorOperator = (typeof MONITOR_OPERATORS)[number];

const NAME_RE = /^[a-z0-9_-]{1,64}$/;

/** rule config = a span-query predicate (empty string = match-all, see EC-1). */
export const ruleConfigSchema = z
  .object({ predicate: z.string() })
  .strict();

/**
 * llm_judge config = a judge prompt + the pinned model name, and optionally the evaluator's own
 * OpenAI-compatible endpoint. With an endpoint, `model` is the model sent to it; without one the
 * server judge (`LOOPTRACE_JUDGE_*`) is called, as before.
 */
export const judgeConfigSchema = z
  .object({ prompt: z.string().min(1), model: z.string().min(1), endpoint: judgeEndpointSchema.optional() })
  .strict();

/** A pass or fail label may not be `abstain`: that label is the judge saying it cannot tell. */
const verdictLabel = z
  .string()
  .refine((l) => l !== ABSTAIN_LABEL, { message: `"${ABSTAIN_LABEL}" is reserved for a judge that abstains` });

/** An evaluator definition (discriminated on `kind`). */
export const evaluatorSchema = z
  .object({
    name: z.string().regex(NAME_RE, "name must match ^[a-z0-9_-]{1,64}$"),
    target: z.string().default(""),
    passLabel: verdictLabel.optional(),
    failLabel: verdictLabel.optional(),
    enabled: z.boolean().default(true),
    // M134 — automatic evaluation. `autoEnabled` defaults FALSE so creating or
    // upgrading an evaluator never silently starts judge spend.
    autoEnabled: z.boolean().default(false),
    sampling: z.number().min(0).max(1).default(1),
    filter: z.array(z.unknown()).default([]),
  })
  .and(
    z.discriminatedUnion("kind", [
      z.object({ kind: z.literal("rule"), config: ruleConfigSchema }),
      z.object({ kind: z.literal("llm_judge"), config: judgeConfigSchema }),
      z.object({ kind: z.literal("metric"), config: metricConfigSchema }),
      z.object({ kind: z.literal("decisions"), config: decisionsConfigSchema }),
    ]),
  );

export type Evaluator = z.infer<typeof evaluatorSchema>;

/** The most traces a rate monitor may look back over. */
export const MAX_MONITOR_WINDOW = 1000;

/** The most clauses a monitor filter may hold, and the most values one `anyOf` clause may list. */
export const MAX_MONITOR_FILTER_CLAUSES = 10;
export const MAX_MONITOR_FILTER_VALUES = 50;

/** A span attribute key as OpenTelemetry names them: `agent.version`, `gen_ai.request.model`. */
const attributeKey = z
  .string()
  .regex(/^[A-Za-z0-9_.:-]{1,128}$/, "attribute must be 1 to 128 characters of [A-Za-z0-9_.:-]");
const attributeValue = z.string().max(1024);

/**
 * One clause of a monitor filter. A trace satisfies it when some span of the trace, in the same
 * workspace, carries the attribute with the value (`eq`) or with one of the values (`anyOf`).
 * Values are compared as text, as `attributes ->> key` reads them.
 */
export const monitorFilterClauseSchema = z.discriminatedUnion("op", [
  z.object({ attribute: attributeKey, op: z.literal("eq"), value: attributeValue }).strict(),
  z
    .object({
      attribute: attributeKey,
      op: z.literal("anyOf"),
      value: z.array(attributeValue).min(1).max(MAX_MONITOR_FILTER_VALUES),
    })
    .strict(),
]);

export type MonitorFilterClause = z.infer<typeof monitorFilterClauseSchema>;

/**
 * A flag-only guard over an evaluator's verdict.
 *
 * `operator` with `threshold` or `labelValue` decides whether one trace breaches. Without a
 * window the monitor breaches on every such trace. With `windowSize` and `rateThreshold` it is
 * a rate monitor: it breaches when the share of breaching traces among the last `windowSize`
 * evaluated traces reaches `rateThreshold`, and only once the window is full.
 *
 * `filter` limits the monitor to the traces that satisfy every clause, so a monitor can watch
 * one agent version (`agent.version = v2`) instead of every verdict of the evaluator in the
 * workspace. An empty filter watches every trace. Two monitors that differ only by their filter
 * are two monitors.
 *
 * `webhookUrl` turns on delivery of each breach as a signed POST. `webhookSecret` is the
 * Standard Webhooks `whsec_` secret that signs it; when omitted the server generates one, and
 * the create response is the only place it is ever returned.
 */
export const monitorSchema = z
  .object({
    evaluatorId: z.string().min(1),
    operator: z.enum(MONITOR_OPERATORS),
    threshold: z.number().optional(),
    labelValue: z.string().optional(),
    enabled: z.boolean().default(true),
    severity: z.enum(MONITOR_SEVERITIES).default("warning"),
    windowSize: z.number().int().min(1).max(MAX_MONITOR_WINDOW).optional(),
    rateThreshold: z.number().gt(0).max(1).optional(),
    filter: z.array(monitorFilterClauseSchema).max(MAX_MONITOR_FILTER_CLAUSES).default([]),
    webhookUrl: z.string().min(1).max(2048).optional(),
    webhookSecret: z
      .string()
      .refine((s) => parseWebhookSecret(s) !== null, "webhookSecret must be whsec_ and 24 to 64 base64 bytes")
      .optional(),
  })
  .strict()
  .superRefine((m, ctx) => {
    if ((m.windowSize === undefined) !== (m.rateThreshold === undefined)) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: [m.windowSize === undefined ? "windowSize" : "rateThreshold"],
        message: "windowSize and rateThreshold go together",
      });
    }
    if (m.webhookSecret !== undefined && m.webhookUrl === undefined) {
      ctx.addIssue({ code: z.ZodIssueCode.custom, path: ["webhookSecret"], message: "webhookSecret needs webhookUrl" });
    }
  });

export type Monitor = z.infer<typeof monitorSchema>;

/** Result of running an evaluator over a selection of spans. */
export interface RunResult {
  evaluator: string;
  /** Total target spans selected for scoring (the denominator for run progress). */
  total: number;
  written: number;
  skipped: number;
  truncated: boolean;
  errors: { spanId: string; reason: string }[];
}

/**
 * Derive the semantic span-kind, mirroring the repository's `DERIVED_SPAN_KIND_SQL`
 * (drizzle-span-repository.ts) so a `kind:` rule agrees with what the operator sees
 * in the list. `chain` needs the trace context (does any span have this as parent),
 * supplied via `hasChildren` — absent context → never `chain` (a lone span is not a
 * chain), the same conservative default the single-span view would show.
 */
export function deriveKind(span: Span, hasChildren = false): string {
  const attrs = span.attributes ?? {};
  const op = attrs["gen_ai.operation.name"];
  const toolAttr = attrs["gen_ai.tool.name"];
  if (toolAttr != null || span.toolName != null || op === "execute_tool") {
    return "tool";
  }
  if (op === "retrieve" || op === "search") return "retriever";
  if (op === "embeddings" || op === "embedding") return "embedding";
  if (op === "chat" || op === "text_completion" || span.model != null) {
    return "llm";
  }
  if (hasChildren) return "chain";
  return "unknown";
}

/** Whether a span satisfies one clause (mirrors the SQL clause semantics, D3). */
function spanSatisfies(
  clause: SpanClause,
  span: Span,
  hasChildren: boolean,
): boolean {
  switch (clause.field) {
    case "name":
      return span.name === clause.value;
    case "model":
      return span.model === clause.value;
    case "status": {
      const isError = span.statusCode != null && /error/i.test(span.statusCode);
      return clause.value === "error" ? isError : !isError;
    }
    case "kind":
      return deriveKind(span, hasChildren) === clause.value;
    case "attr": {
      // M92 — mirror the SQL `attributes ->> key = value` (text equality). A missing key is
      // not a match; a present value is compared as text (the `->>` operator yields text).
      const attrs = span.attributes as Record<string, unknown> | undefined;
      const raw = attrs?.[clause.key];
      return raw != null && String(raw) === clause.value;
    }
  }
}

/**
 * Validate a rule predicate at the create boundary (EC-1). A NON-empty predicate
 * MUST parse to ≥ 1 clause — otherwise a typo silently matches every span (pass-all
 * footgun). An explicitly empty predicate (`""`) is allowed and means match-all.
 * Returns null when valid, or a reason string when invalid.
 */
export function validatePredicate(predicate: string): string | null {
  if (predicate.trim() === "") return null; // explicit match-all
  const { clauses } = parseSpanQuery(predicate);
  if (clauses.length === 0) {
    return "predicate parses to zero valid clauses (would match every span)";
  }
  return null;
}

/**
 * Whether a span matches a span-query predicate (every clause satisfied; an empty
 * predicate matches all). Total — never throws. Reused by `evaluateRule` AND by the
 * engine's target selector (which span-query picks the spans to evaluate, D3).
 */
export function spanMatchesPredicate(
  predicate: string,
  span: Span,
  hasChildren = false,
): boolean {
  const { clauses } = parseSpanQuery(predicate);
  return clauses.every((c) => spanSatisfies(c, span, hasChildren));
}

/**
 * Evaluate a rule evaluator against one span. Match (every clause satisfied, or an
 * empty predicate) → pass verdict; otherwise fail. Total — never throws.
 */
export function evaluateRule(
  ev: Extract<Evaluator, { kind: "rule" }>,
  span: Span,
  hasChildren = false,
): Verdict {
  const matched = spanMatchesPredicate(ev.config.predicate, span, hasChildren);
  return matched
    ? { score: 1, label: ev.passLabel ?? "pass" }
    : { score: 0, label: ev.failLabel ?? "fail" };
}

/**
 * Evaluate a guard against a verdict. Returns true when the verdict BREACHES the
 * guard. Null-safe: a score operator over a verdict with no score is NOT a breach.
 *
 * This is the canonical, unit-tested spec of the guard operator semantics. The
 * production breach query (`DrizzleEvaluatorRepository.listBreachingTraces`) MIRRORS
 * this CASE in SQL for set-based efficiency; the two MUST stay in lock-step (the
 * repo's integration operator-matrix test guards the SQL side). `eq` uses exact
 * equality — meaningful for the 0/1 rule scores; for an arbitrary judge score in
 * [0,1] prefer a threshold operator (lt/lte/gt/gte) over exact `eq` (EVAL-4).
 */
export function evaluateMonitor(monitor: Monitor, verdict: Verdict): boolean {
  if (monitor.operator === "label_eq") {
    return verdict.label != null && verdict.label === monitor.labelValue;
  }
  const s = verdict.score;
  const t = monitor.threshold;
  if (s == null || t == null) return false;
  switch (monitor.operator) {
    case "lt":
      return s < t;
    case "lte":
      return s <= t;
    case "gt":
      return s > t;
    case "gte":
      return s >= t;
    case "eq":
      return s === t;
  }
}

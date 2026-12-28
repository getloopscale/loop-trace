/**
 * Per-model USD price, per single token, split by input vs output (M5 ADR D1).
 * Cache rates (M52 / looptrace#71 Finding 1) are OPTIONAL for backward compatibility:
 * a price row without them prices cache tokens at 0. Authoritative Anthropic multipliers
 * (claude-api pricing ref): cache-read = 0.1× input, cache-creation (ephemeral 5-min,
 * which Claude Code uses) = 1.25× input.
 */
import { roundUsd } from "./tool-stats.js";

export interface ModelPrice {
  inputPerToken: number;
  outputPerToken: number;
  cacheReadPerToken?: number;
  cacheCreationPerToken?: number;
}

/** Configurable price table: model name → price. Injectable (DIP) for risk #1. */
export type PriceTable = Record<string, ModelPrice>;

/** Per-model token usage of a trace (summed from its spans). */
export interface ModelUsage {
  model: string;
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens?: number;
  cacheCreationTokens?: number;
}

/**
 * Resolve a model's price: exact match first, else the LONGEST table key that is a
 * prefix of the model id — so dated/snapshot ids ("gpt-4o-2024-08-06",
 * "claude-3-5-sonnet-20241022") price as their base model, while "gpt-4o-mini"
 * still resolves to itself (longest prefix wins over "gpt-4o"). Unknown → undefined.
 */
export function resolveModelPrice(
  model: string,
  table: PriceTable,
): ModelPrice | undefined {
  const exact = table[model];
  if (exact !== undefined) return exact;
  let bestKey: string | undefined;
  for (const key of Object.keys(table)) {
    if (model.startsWith(key) && (bestKey === undefined || key.length > bestKey.length)) {
      bestKey = key;
    }
  }
  return bestKey !== undefined ? table[bestKey] : undefined;
}

/**
 * Total USD cost of a trace: `Σ (inputTokens·inputPerToken + outputTokens·outputPerToken
 * + cacheReadTokens·cacheReadPerToken + cacheCreationTokens·cacheCreationPerToken)` over
 * each model's usage (M52 / looptrace#71 Finding 1 — cache tokens were previously excluded,
 * materially understating cost for cache-heavy agents like Claude Code). Pure + deterministic
 * (no clock/IO). A model with no matching price (exact or prefix) contributes 0 (documented
 * degradation — risk #1); a cache token count with no matching cache rate also contributes 0
 * (backward compat). Rounded to 6 decimals to bound float drift in storage/display.
 */
export function computeTraceCost(usage: ModelUsage[], table: PriceTable): number {
  let total = 0;
  for (const u of usage) total += estimateUsd(u, table);
  // A precisão de USD vive em `roundUsd` (tool-stats), não inline aqui: quando ela estava
  // duplicada, o agregado de sessão divergiu para 3 casas e zerou custos reais (#121).
  return roundUsd(total);
}

/** Unrounded price-table estimate of one model's usage; an unknown model is 0. */
function estimateUsd(u: ModelUsage, table: PriceTable): number {
  const price = resolveModelPrice(u.model, table);
  if (price === undefined) return 0;
  let usd = u.inputTokens * price.inputPerToken + u.outputTokens * price.outputPerToken;
  if (price.cacheReadPerToken !== undefined) {
    usd += (u.cacheReadTokens ?? 0) * price.cacheReadPerToken;
  }
  if (price.cacheCreationPerToken !== undefined) {
    usd += (u.cacheCreationTokens ?? 0) * price.cacheCreationPerToken;
  }
  return usd;
}

/**
 * The span attribute that carries the cost its caller measured, in USD (#75). Langfuse and
 * LiteLLM read the same key; an agent that knows its exact cost (a subscription harness, a
 * gateway that bills per call) sends it, and the price table is then only a fallback.
 */
export const REPORTED_COST_ATTRIBUTE = "gen_ai.usage.cost";

/**
 * Read a `gen_ai.usage.cost` attribute value. A finite non-negative number, or a string of one
 * (OTLP/JSON encodes `intValue` as a string), is a reported cost. Anything else is `invalid`, so
 * ingest drops the value and counts it rather than storing a cost nobody measured.
 */
export function readReportedCost(value: unknown): { costUsd: number } | { invalid: true } | undefined {
  if (value === undefined || value === null) return undefined;
  const n =
    typeof value === "number"
      ? value
      : typeof value === "string" && value.trim() !== ""
        ? Number(value)
        : Number.NaN;
  return Number.isFinite(n) && n >= 0 ? { costUsd: n } : { invalid: true };
}

/** Where a trace's cost came from: every costed span reported it, none did, or some did. */
export type CostSource = "reported" | "estimated" | "mixed";
export const COST_SOURCES = ["reported", "estimated", "mixed"] as const satisfies readonly CostSource[];

/** Narrow a stored `traces.cost_source` text to a {@link CostSource}; anything else is absent. */
export function isCostSource(value: unknown): value is CostSource {
  return typeof value === "string" && (COST_SOURCES as readonly string[]).includes(value);
}

/**
 * What one span contributes to a cost. Every field is linear in the cost, so a group of spans
 * summed together (same model, all with or all without a reported cost) prices the same as its
 * members one by one: the repository passes such groups instead of every span.
 */
export interface SpanCostInput {
  model?: string;
  inputTokens?: number;
  outputTokens?: number;
  cacheReadTokens?: number;
  cacheCreationTokens?: number;
  reportedCostUsd?: number;
}

/**
 * The one place that decides a span's cost (#75): the cost the span reported wins; otherwise the
 * price table's estimate for its model (0 for a model the table does not know). A span with
 * neither a reported cost nor a model (a tool or interaction span) has no cost. Unrounded.
 */
export function spanCost(
  span: SpanCostInput,
  table: PriceTable,
): { costUsd: number; source: "reported" | "estimated" } | undefined {
  if (span.reportedCostUsd !== undefined) {
    return { costUsd: span.reportedCostUsd, source: "reported" };
  }
  if (span.model === undefined) return undefined;
  const costUsd = estimateUsd(
    {
      model: span.model,
      inputTokens: span.inputTokens ?? 0,
      outputTokens: span.outputTokens ?? 0,
      cacheReadTokens: span.cacheReadTokens ?? 0,
      cacheCreationTokens: span.cacheCreationTokens ?? 0,
    },
    table,
  );
  return { costUsd, source: "estimated" };
}

/**
 * A trace's cost: the sum of its spans' costs as `spanCost` decides each one, rounded once, and
 * whether it was reported, estimated or both. A trace where no span reported a cost is
 * `estimated`, even at 0, because the 0 is the price table's answer.
 */
export function traceCost(
  spans: SpanCostInput[],
  table: PriceTable,
): { costUsd: number; costSource: CostSource } {
  let total = 0;
  let reported = 0;
  let estimated = 0;
  for (const s of spans) {
    const cost = spanCost(s, table);
    if (cost === undefined) continue;
    total += cost.costUsd;
    if (cost.source === "reported") reported += 1;
    else estimated += 1;
  }
  const costSource: CostSource =
    reported > 0 && estimated > 0 ? "mixed" : reported > 0 ? "reported" : "estimated";
  return { costUsd: roundUsd(total), costSource };
}

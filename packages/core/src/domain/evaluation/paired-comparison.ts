import { z } from "zod";

import type { ExperimentRunItem } from "./experiment.js";
import { itemOutcome } from "./experiment.js";

/**
 * Paired comparison of two experiment runs over the same dataset version. PURE: no DB, no I/O.
 *
 * Each item the two runs share is one pair, and every statistic is over the per-item difference
 * d = candidate - baseline: its mean, its standard error sd(d) / sqrt(n) with the sample standard
 * deviation (n - 1), a 95% interval mean -+ z(0.975) * se under the normal approximation, and the
 * minimum detectable effect (z(0.975) + z(0.80)) * se, the smallest true difference a two-sided test at
 * alpha 0.05 would find with 80% power for this n and this spread. Pairing removes the variance the two
 * runs share (an item that is hard for both), which an unpaired difference of means keeps.
 *
 * The pass rate is a paired difference of proportions, and the plain Wald interval above collapses to a
 * point when no pair is discordant (sd 0), which would call a candidate non-inferior on two items. Its
 * interval is the Agresti-Min adjusted Wald interval instead (Agresti and Min, "Simple improved
 * confidence intervals for comparing matched proportions", Statistics in Medicine 24, 2005): add 0.5 to
 * each of the four cells of the 2x2 table, then take the Wald difference and standard error over the
 * n + 2 adjusted pairs. The reported `difference` stays the plain estimate; the standard error, the
 * interval and the minimum detectable effect are the adjusted ones. Each metric names its `method`.
 *
 * The verdict is a non-inferiority test against a margin the caller gives, read from the interval:
 * - higher is better (pass rate, score): non-inferior when the lower bound is above -margin, inferior
 *   when the upper bound is below -margin;
 * - lower is better (cost, latency): non-inferior when the upper bound is below +margin, inferior when
 *   the lower bound is above +margin;
 * - anything else is inconclusive, and so is a metric with fewer than two pairs.
 */

/** z(0.975): the two-sided 95% normal quantile. */
export const Z_95 = 1.959963984540054;
/** z(0.80): the normal quantile for 80% power. */
export const Z_POWER_80 = 0.8416212335729143;

export const METRIC_DIRECTIONS = ["higher_is_better", "lower_is_better"] as const;
export type MetricDirection = (typeof METRIC_DIRECTIONS)[number];

/** `wald`: the normal interval over the paired differences. `agresti_min_wald`: the adjusted one above. */
export const INTERVAL_METHODS = ["wald", "agresti_min_wald"] as const;
export type IntervalMethod = (typeof INTERVAL_METHODS)[number];

export const NON_INFERIORITY_VERDICTS = ["non_inferior", "inferior", "inconclusive"] as const;
export type NonInferiorityVerdict = (typeof NON_INFERIORITY_VERDICTS)[number];

export const pairedMetricComparisonSchema = z
  .object({
    direction: z.enum(METRIC_DIRECTIONS),
    method: z.enum(INTERVAL_METHODS),
    /** Pairs where both runs have this metric. */
    n: z.number().int().nonnegative(),
    baselineMean: z.number().nullable(),
    candidateMean: z.number().nullable(),
    /** Mean of candidate - baseline over the pairs. */
    difference: z.number().nullable(),
    standardError: z.number().nullable(),
    ci95: z.object({ lower: z.number(), upper: z.number() }).strict().nullable(),
    minimumDetectableEffect: z.number().nullable(),
    margin: z.number().nullable(),
    /** Null when the caller gave no margin for this metric. */
    verdict: z.enum(NON_INFERIORITY_VERDICTS).nullable(),
  })
  .strict();
export type PairedMetricComparison = z.infer<typeof pairedMetricComparisonSchema>;

function mean(values: number[]): number {
  return values.reduce((a, b) => a + b, 0) / values.length;
}

function verdictFor(
  ci: { lower: number; upper: number } | null,
  direction: MetricDirection,
  margin: number,
): NonInferiorityVerdict {
  if (ci === null) return "inconclusive";
  if (direction === "higher_is_better") {
    if (ci.lower > -margin) return "non_inferior";
    if (ci.upper < -margin) return "inferior";
    return "inconclusive";
  }
  if (ci.upper < margin) return "non_inferior";
  if (ci.lower > margin) return "inferior";
  return "inconclusive";
}

/**
 * The paired statistics over `[baseline, candidate]` pairs. `margin` is in the metric's own unit (a
 * proportion for the pass rate, USD for cost, milliseconds for latency); without one the verdict is null.
 */
export function comparePairedDifferences(
  pairs: ReadonlyArray<readonly [number, number]>,
  direction: MetricDirection,
  margin?: number,
): PairedMetricComparison {
  const n = pairs.length;
  const verdictMargin = margin ?? null;
  if (n === 0) {
    return {
      direction,
      method: "wald",
      n,
      baselineMean: null,
      candidateMean: null,
      difference: null,
      standardError: null,
      ci95: null,
      minimumDetectableEffect: null,
      margin: verdictMargin,
      verdict: verdictMargin === null ? null : "inconclusive",
    };
  }
  const differences = pairs.map(([b, c]) => c - b);
  const difference = mean(differences);
  let standardError: number | null = null;
  let ci95: { lower: number; upper: number } | null = null;
  let minimumDetectableEffect: number | null = null;
  if (n >= 2) {
    const variance = differences.reduce((sum, d) => sum + (d - difference) ** 2, 0) / (n - 1);
    standardError = Math.sqrt(variance) / Math.sqrt(n);
    ci95 = { lower: difference - Z_95 * standardError, upper: difference + Z_95 * standardError };
    minimumDetectableEffect = (Z_95 + Z_POWER_80) * standardError;
  }
  return {
    direction,
    method: "wald",
    n,
    baselineMean: mean(pairs.map(([b]) => b)),
    candidateMean: mean(pairs.map(([, c]) => c)),
    difference,
    standardError,
    ci95,
    minimumDetectableEffect,
    margin: verdictMargin,
    verdict: verdictMargin === null ? null : verdictFor(ci95, direction, verdictMargin),
  };
}

/**
 * The paired pass-rate comparison over `[baseline, candidate]` outcomes (1 passed, 0 failed), with the
 * Agresti-Min adjusted Wald interval. Higher is better; `margin` is a proportion.
 */
export function comparePairedProportions(
  pairs: ReadonlyArray<readonly [0 | 1, 0 | 1]>,
  margin?: number,
): PairedMetricComparison {
  const plain = comparePairedDifferences(pairs, "higher_is_better", margin);
  const n = pairs.length;
  if (n === 0) return { ...plain, method: "agresti_min_wald" };
  // The discordant cells: baseline passed and candidate failed, and the other way round.
  const baselineOnly = pairs.filter(([b, c]) => b === 1 && c === 0).length;
  const candidateOnly = pairs.filter(([b, c]) => b === 0 && c === 1).length;
  const adjustedN = n + 2;
  const pBaselineOnly = (baselineOnly + 0.5) / adjustedN;
  const pCandidateOnly = (candidateOnly + 0.5) / adjustedN;
  const adjustedDifference = pCandidateOnly - pBaselineOnly;
  const standardError = Math.sqrt(
    (pBaselineOnly + pCandidateOnly - (pCandidateOnly - pBaselineOnly) ** 2) / adjustedN,
  );
  const ci95 = {
    lower: adjustedDifference - Z_95 * standardError,
    upper: adjustedDifference + Z_95 * standardError,
  };
  return {
    ...plain,
    method: "agresti_min_wald",
    standardError,
    ci95,
    minimumDetectableEffect: (Z_95 + Z_POWER_80) * standardError,
    verdict: margin === undefined ? null : verdictFor(ci95, "higher_is_better", margin),
  };
}

/** The non-inferiority margins, one per metric, each optional. */
export interface PairedMargins {
  passRate?: number;
  score?: number;
  costUsd?: number;
  latencyMs?: number;
}

export const pairedRunComparisonSchema = z
  .object({
    /** Items present in both runs. */
    n: z.number().int().nonnegative(),
    discordantPairs: z
      .object({
        total: z.number().int().nonnegative(),
        baselinePassedOnly: z.number().int().nonnegative(),
        candidatePassedOnly: z.number().int().nonnegative(),
      })
      .strict(),
    /** Items the candidate has and the baseline does not, sorted. */
    missingInBaseline: z.array(z.string()),
    /** Items the baseline has and the candidate does not, sorted. */
    missingInCandidate: z.array(z.string()),
    confidenceLevel: z.number(),
    power: z.number(),
    alpha: z.number(),
    metrics: z
      .object({
        passRate: pairedMetricComparisonSchema,
        score: pairedMetricComparisonSchema,
        costUsd: pairedMetricComparisonSchema,
        latencyMs: pairedMetricComparisonSchema,
      })
      .strict(),
  })
  .strict();
export type PairedRunComparison = z.infer<typeof pairedRunComparisonSchema>;

function finite(v: number | undefined): v is number {
  return typeof v === "number" && Number.isFinite(v);
}

/**
 * Pair two runs' items by dataset item and compare pass rate, score, cost and latency. A pair enters a
 * metric only when both sides have it (an item with no score is left out of the score, never counted as 0).
 */
export function compareRunsPaired(
  baseline: readonly ExperimentRunItem[],
  candidate: readonly ExperimentRunItem[],
  margins: PairedMargins,
): PairedRunComparison {
  const candidateById = new Map(candidate.map((i) => [i.datasetItemTraceId, i]));
  const baselineIds = new Set(baseline.map((i) => i.datasetItemTraceId));
  const pass: Array<[0 | 1, 0 | 1]> = [];
  const score: Array<[number, number]> = [];
  const cost: Array<[number, number]> = [];
  const latency: Array<[number, number]> = [];
  let baselinePassedOnly = 0;
  let candidatePassedOnly = 0;
  const missingInCandidate: string[] = [];

  for (const b of baseline) {
    const c = candidateById.get(b.datasetItemTraceId);
    if (c === undefined) {
      missingInCandidate.push(b.datasetItemTraceId);
      continue;
    }
    const bo = itemOutcome(b);
    const co = itemOutcome(c);
    pass.push([bo.passed ? 1 : 0, co.passed ? 1 : 0]);
    if (bo.passed && !co.passed) baselinePassedOnly += 1;
    if (!bo.passed && co.passed) candidatePassedOnly += 1;
    if (bo.score !== undefined && co.score !== undefined) score.push([bo.score, co.score]);
    if (finite(b.costUsd) && finite(c.costUsd)) cost.push([b.costUsd, c.costUsd]);
    if (finite(b.latencyMs) && finite(c.latencyMs)) latency.push([b.latencyMs, c.latencyMs]);
  }
  const missingInBaseline = candidate
    .map((i) => i.datasetItemTraceId)
    .filter((id) => !baselineIds.has(id));

  return {
    n: pass.length,
    discordantPairs: {
      total: baselinePassedOnly + candidatePassedOnly,
      baselinePassedOnly,
      candidatePassedOnly,
    },
    missingInBaseline: missingInBaseline.sort(),
    missingInCandidate: missingInCandidate.sort(),
    confidenceLevel: 0.95,
    power: 0.8,
    alpha: 0.05,
    metrics: {
      passRate: comparePairedProportions(pass, margins.passRate),
      score: comparePairedDifferences(score, "higher_is_better", margins.score),
      costUsd: comparePairedDifferences(cost, "lower_is_better", margins.costUsd),
      latencyMs: comparePairedDifferences(latency, "lower_is_better", margins.latencyMs),
    },
  };
}

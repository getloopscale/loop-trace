import { describe, expect, it } from "vitest";

import type { ExperimentRunItem } from "./experiment.js";
import {
  comparePairedDifferences,
  comparePairedProportions,
  compareRunsPaired,
  Z_95,
  Z_POWER_80,
} from "./paired-comparison.js";

/**
 * Every expected number below was computed by hand from the definitions, not read back from the code.
 *
 * Wald (score, cost, latency): d_i = candidate_i - baseline_i, mean = sum(d)/n,
 * sd = sqrt(sum((d - mean)^2) / (n - 1)), se = sd / sqrt(n), ci = mean -+ 1.959964 * se,
 * mde = (1.959964 + 0.841621) * se.
 *
 * Agresti-Min (pass rate): with b = pairs the baseline alone passed and c = pairs the candidate alone
 * passed, n* = n + 2, p_b = (b + 0.5) / n*, p_c = (c + 0.5) / n*, d* = p_c - p_b,
 * se = sqrt((p_b + p_c - d*^2) / n*), ci = d* -+ 1.959964 * se. The reported difference is (c - b) / n.
 */

function outcomes(lost: number, same: number): Array<[0 | 1, 0 | 1]> {
  return [
    ...Array.from({ length: lost }, (): [0 | 1, 0 | 1] => [1, 0]),
    ...Array.from({ length: same }, (_, i): [0 | 1, 0 | 1] => (i % 2 === 0 ? [1, 1] : [0, 0])),
  ];
}

describe("comparePairedProportions (pass rate, Agresti-Min adjusted Wald)", () => {
  it("40 pairs where the candidate fails 2 items the baseline passed", () => {
    // n* = 42; p_b = 2.5/42, p_c = 0.5/42; d* = -2/42 = -0.0476190
    // se = sqrt((3/42 - (2/42)^2) / 42) = sqrt(0.0016467) = 0.0405794
    // ci = -0.0476190 -+ 1.959964 * 0.0405794 = [-0.1271533, 0.0319152]; mde = 2.801585 * 0.0405794 = 0.1136867
    const r = comparePairedProportions(outcomes(2, 38), 0.1);
    expect(r.method).toBe("agresti_min_wald");
    expect(r.n).toBe(40);
    expect(r.difference).toBeCloseTo(-0.05, 10);
    expect(r.standardError).toBeCloseTo(0.0405794, 6);
    expect(r.ci95?.lower).toBeCloseTo(-0.1271533, 6);
    expect(r.ci95?.upper).toBeCloseTo(0.0319152, 6);
    expect(r.minimumDetectableEffect).toBeCloseTo(0.1136867, 6);
    // The lower bound is below -0.1 and the upper bound above it: the data cannot rule out a loss larger
    // than the margin, nor show one.
    expect(r.verdict).toBe("inconclusive");
  });

  it("40 pairs where the candidate fails 8 items the baseline passed", () => {
    // n* = 42; d* = -8/42 = -0.1904762; se = sqrt((9/42 - (8/42)^2) / 42) = 0.0651015
    // ci = [-0.3180728, -0.0628796]: the upper bound is above -0.1, so not proven inferior.
    const r = comparePairedProportions(outcomes(8, 32), 0.1);
    expect(r.difference).toBeCloseTo(-0.2, 10);
    expect(r.standardError).toBeCloseTo(0.0651015, 6);
    expect(r.ci95?.lower).toBeCloseTo(-0.3180728, 6);
    expect(r.ci95?.upper).toBeCloseTo(-0.0628796, 6);
    expect(r.verdict).toBe("inconclusive");
  });

  it("is non-inferior when the lower bound is above minus the margin", () => {
    // 200 pairs, 2 lost: n* = 202; d* = -2/202 = -0.0099010; se = sqrt((3/202 - (2/202)^2) / 202) = 0.0085462
    // ci = [-0.0266512, 0.0068492]; -0.0267 > -0.1
    const r = comparePairedProportions(outcomes(2, 198), 0.1);
    expect(r.standardError).toBeCloseTo(0.0085462, 6);
    expect(r.ci95?.lower).toBeCloseTo(-0.0266512, 6);
    expect(r.verdict).toBe("non_inferior");
  });

  it("is inferior when the upper bound is below minus the margin", () => {
    // 40 pairs, 20 lost: n* = 42; d* = -20/42 = -0.4761905; se = sqrt((21/42 - (20/42)^2) / 42) = 0.0806584
    // ci = [-0.6342780, -0.3181029]; -0.318 < -0.1
    const r = comparePairedProportions(outcomes(20, 20), 0.1);
    expect(r.ci95?.upper).toBeCloseTo(-0.3181029, 6);
    expect(r.verdict).toBe("inferior");
  });

  it("does not collapse with zero discordant pairs, nor call five items non-inferior", () => {
    // n = 5, no discordant pair: n* = 7; p_b = p_c = 0.5/7; d* = 0; se = sqrt((1/7) / 7) = 1/7 = 0.1428571
    // ci = [-0.2799949, 0.2799949]: the plain Wald interval would be [0, 0] and say non_inferior.
    const r = comparePairedProportions(outcomes(0, 5), 0.1);
    expect(r.difference).toBe(0);
    expect(r.standardError).toBeCloseTo(0.1428571, 6);
    expect(r.ci95?.lower).toBeCloseTo(-0.2799949, 6);
    expect(r.ci95?.upper).toBeCloseTo(0.2799949, 6);
    expect(r.verdict).toBe("inconclusive");
    expect(comparePairedDifferences(outcomes(0, 5), "higher_is_better", 0.1).ci95).toEqual({ lower: 0, upper: 0 });
  });

  it("gives an interval from one pair and no verdict without a margin", () => {
    // n = 1, lost: n* = 3; p_b = 1.5/3, p_c = 0.5/3; d* = -1/3; se = sqrt((2/3 - 1/9) / 3) = 0.4303315
    const one = comparePairedProportions([[1, 0]], 0.1);
    expect(one.difference).toBe(-1);
    expect(one.standardError).toBeCloseTo(0.4303315, 6);
    expect(one.verdict).toBe("inconclusive");
    expect(comparePairedProportions(outcomes(2, 38)).verdict).toBeNull();
    const none = comparePairedProportions([], 0.1);
    expect(none.difference).toBeNull();
    expect(none.ci95).toBeNull();
    expect(none.method).toBe("agresti_min_wald");
  });
});

describe("comparePairedDifferences (Wald, higher is better)", () => {
  it("40 differences: 2 of -1 and 38 of 0", () => {
    // mean = -0.05; sd = sqrt(1.9 / 39) = 0.2207214; se = 0.0348991; ci = [-0.1184010, 0.0184010]
    const r = comparePairedDifferences(outcomes(2, 38), "higher_is_better", 0.1);
    expect(r.method).toBe("wald");
    expect(r.standardError).toBeCloseTo(0.0348991, 6);
    expect(r.ci95?.lower).toBeCloseTo(-0.118401, 6);
    expect(r.ci95?.upper).toBeCloseTo(0.018401, 6);
    expect(r.minimumDetectableEffect).toBeCloseTo(0.0977729, 6);
    expect(r.verdict).toBe("inconclusive");
  });

  it("gives no verdict without a margin, and no interval below two pairs", () => {
    expect(comparePairedDifferences(outcomes(2, 38), "higher_is_better").verdict).toBeNull();
    const one = comparePairedDifferences([[1, 0]], "higher_is_better", 0.1);
    expect(one.n).toBe(1);
    expect(one.difference).toBe(-1);
    expect(one.standardError).toBeNull();
    expect(one.ci95).toBeNull();
    expect(one.minimumDetectableEffect).toBeNull();
    expect(one.verdict).toBe("inconclusive");
    const none = comparePairedDifferences([], "higher_is_better", 0.1);
    expect(none.difference).toBeNull();
    expect(none.baselineMean).toBeNull();
  });

  it("uses the normal quantiles for a 95% interval and 80% power", () => {
    expect(Z_95).toBeCloseTo(1.959964, 6);
    expect(Z_POWER_80).toBeCloseTo(0.841621, 6);
  });
});

describe("comparePairedDifferences (lower is better: cost and latency)", () => {
  // candidate - baseline = [0.5, 0.7, 0.6, 0.4]: mean = 0.55; sd = sqrt(0.05 / 3) = 0.1290994
  // se = 0.0645497; ci = [0.4234849, 0.6765151]; mde = 0.1808415
  const pairs: Array<[number, number]> = [
    [1, 1.5],
    [1, 1.7],
    [2, 2.6],
    [2, 2.4],
  ];

  it("computes the same statistics and names the direction", () => {
    const r = comparePairedDifferences(pairs, "lower_is_better", 1);
    expect(r.direction).toBe("lower_is_better");
    expect(r.baselineMean).toBeCloseTo(1.5, 10);
    expect(r.candidateMean).toBeCloseTo(2.05, 10);
    expect(r.difference).toBeCloseTo(0.55, 10);
    expect(r.standardError).toBeCloseTo(0.0645497, 6);
    expect(r.ci95?.lower).toBeCloseTo(0.4234849, 6);
    expect(r.ci95?.upper).toBeCloseTo(0.6765151, 6);
    expect(r.minimumDetectableEffect).toBeCloseTo(0.1808415, 6);
  });

  it("is non-inferior when the upper bound is below the margin", () => {
    expect(comparePairedDifferences(pairs, "lower_is_better", 1).verdict).toBe("non_inferior");
  });

  it("is inferior when the lower bound is above the margin", () => {
    expect(comparePairedDifferences(pairs, "lower_is_better", 0.3).verdict).toBe("inferior");
  });

  it("is inconclusive when the interval holds the margin", () => {
    expect(comparePairedDifferences(pairs, "lower_is_better", 0.5).verdict).toBe("inconclusive");
  });
});

function result(id: string, passed: boolean, over: Partial<ExperimentRunItem> = {}): ExperimentRunItem {
  return {
    datasetItemTraceId: id,
    promptTokens: 0,
    completionTokens: 0,
    totalTokens: 0,
    latencyMs: 100,
    model: "",
    scores: [],
    passed,
    ...over,
  };
}

describe("compareRunsPaired", () => {
  it("pairs by item, counts discordant pairs and names the items missing on either side", () => {
    const baseline = [
      result("a", true, { score: 1, costUsd: 0.1, latencyMs: 100 }),
      result("b", true, { score: 0.5, costUsd: 0.2, latencyMs: 200 }),
      result("c", false, { score: 0, costUsd: 0.3, latencyMs: 300 }),
      result("only-baseline", true),
    ];
    const candidate = [
      result("c", true, { score: 1, costUsd: 0.4, latencyMs: 330 }),
      result("a", true, { score: 0.5, costUsd: 0.1, latencyMs: 90 }),
      result("b", false, { latencyMs: 250 }),
      result("only-candidate", false),
    ];
    const r = compareRunsPaired(baseline, candidate, { passRate: 0.1 });
    expect(r.n).toBe(3);
    expect(r.discordantPairs).toEqual({ total: 2, baselinePassedOnly: 1, candidatePassedOnly: 1 });
    expect(r.missingInBaseline).toEqual(["only-candidate"]);
    expect(r.missingInCandidate).toEqual(["only-baseline"]);
    // pass: baseline [1,1,0], candidate [1,0,1] -> d = [0,-1,1], mean 0
    expect(r.metrics.passRate.n).toBe(3);
    expect(r.metrics.passRate.method).toBe("agresti_min_wald");
    expect(r.metrics.latencyMs.method).toBe("wald");
    expect(r.metrics.passRate.difference).toBeCloseTo(0, 10);
    expect(r.metrics.passRate.baselineMean).toBeCloseTo(2 / 3, 10);
    expect(r.metrics.passRate.margin).toBe(0.1);
    // score: only a and c have it on both sides -> d = [-0.5, 1]
    expect(r.metrics.score.n).toBe(2);
    expect(r.metrics.score.difference).toBeCloseTo(0.25, 10);
    expect(r.metrics.score.verdict).toBeNull();
    // cost: a and c -> d = [0, 0.1]
    expect(r.metrics.costUsd.n).toBe(2);
    expect(r.metrics.costUsd.direction).toBe("lower_is_better");
    expect(r.metrics.costUsd.difference).toBeCloseTo(0.05, 10);
    // latency: all three -> d = [-10, 50, 30], mean 70/3
    expect(r.metrics.latencyMs.n).toBe(3);
    expect(r.metrics.latencyMs.difference).toBeCloseTo(70 / 3, 10);
  });

  it("derives pass and score from the evaluator scores of a provider run item", () => {
    const baseline = [result("a", true, { passed: undefined, scores: [{ name: "acc", score: 0.8 }] })];
    const candidate = [result("a", true, { passed: undefined, scores: [{ name: "acc", score: 0.2 }] })];
    const r = compareRunsPaired(baseline, candidate, {});
    expect(r.discordantPairs.baselinePassedOnly).toBe(1);
    expect(r.metrics.score.difference).toBeCloseTo(-0.6, 10);
  });
});

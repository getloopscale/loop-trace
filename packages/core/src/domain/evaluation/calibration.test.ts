import { describe, expect, it } from "vitest";

import {
  calibrationRequestSchema,
  classifyJudgeVerdict,
  computeCalibration,
  pairVerdicts,
  promptHash,
  type CalibrationPair,
} from "./calibration.js";

/** Builds the pairs of a confusion matrix: rows are the judge, columns the ground truth. */
function pairs(counts: { tp: number; fp: number; fn: number; tn: number; abstain?: number }): CalibrationPair[] {
  const out: CalibrationPair[] = [];
  const push = (n: number, judge: CalibrationPair["judge"], truth: CalibrationPair["truth"]) => {
    for (let i = 0; i < n; i += 1) out.push({ judge, truth });
  };
  push(counts.tp, "pass", "pass");
  push(counts.fp, "pass", "fail");
  push(counts.fn, "fail", "pass");
  push(counts.tn, "fail", "fail");
  push(counts.abstain ?? 0, "abstain", "pass");
  return out;
}

describe("computeCalibration", () => {
  // Hand computation, 10 pairs, TP=4 FP=1 FN=1 TN=4:
  //   po = 8/10 = 0.8; both raters say pass 5/10, so pe = 0.5*0.5 + 0.5*0.5 = 0.5
  //   kappa = (0.8 - 0.5) / (1 - 0.5) = 0.6
  //   Fleiss, Cohen and Everitt (1969):
  //     sum_i p_ii [1 - (p_i. + p_.i)(1 - k)]^2       = 2 * 0.4 * (1 - 1 * 0.4)^2 = 0.288
  //     (1 - k)^2 sum_{i!=j} p_ij (p_.i + p_j.)^2     = 0.16 * (0.1 * 1 + 0.1 * 1) = 0.032
  //     [k - pe (1 - k)]^2                            = (0.6 - 0.2)^2 = 0.16
  //     var = (0.288 + 0.032 - 0.16) / (10 * 0.25) = 0.064, se = sqrt(0.064)
  it("matches the hand computed agreement, kappa and its standard error on a balanced matrix", () => {
    const result = computeCalibration(pairs({ tp: 4, fp: 1, fn: 1, tn: 4 }));
    expect(result.n).toBe(10);
    expect(result.confusion).toEqual({ truePass: 4, falsePass: 1, falseFail: 1, trueFail: 4 });
    expect(result.agreement).toBeCloseTo(0.8, 12);
    expect(result.kappa).toBeCloseTo(0.6, 12);
    expect(result.kappaStandardError).toBeCloseTo(Math.sqrt(0.064), 12);
    expect(result.truePositiveRate).toBeCloseTo(0.8, 12);
    expect(result.falsePassRate).toBeCloseTo(0.2, 12);
    expect(result.abstained).toBe(0);
    expect(result.abstentionRate).toBe(0);
  });

  // Hand computation, TP=6 FP=2 FN=1 TN=1 and 2 abstentions:
  //   n = 10 decided pairs; po = 7/10
  //   judge pass 8/10, truth pass 7/10: pe = 0.8*0.7 + 0.2*0.3 = 0.62
  //   kappa = 0.08 / 0.38 = 4/19
  //   term1 = 0.6 (1 - 1.5 * 15/19)^2 + 0.1 (1 - 0.5 * 15/19)^2  = 0.0569944598...
  //   term2 = (15/19)^2 (0.2 (0.7 + 0.2)^2 + 0.1 (0.3 + 0.8)^2)  = 0.1763850415...
  //   term3 = (4/19 - 0.62 * 15/19)^2 = (-5.3/19)^2              = 0.0778116343...
  //   var = (term1 + term2 - term3) / (10 * 0.38^2) = 0.1077339800..., se = 0.3282285483...
  //   true positive rate = 6/7, false pass rate = 2/(2+1), abstention rate = 2/12
  it("matches the hand computed figures on an unbalanced matrix and leaves abstentions out of every rate", () => {
    const result = computeCalibration(pairs({ tp: 6, fp: 2, fn: 1, tn: 1, abstain: 2 }));
    expect(result.n).toBe(10);
    expect(result.agreement).toBeCloseTo(0.7, 12);
    expect(result.kappa).toBeCloseTo(4 / 19, 12);
    expect(result.kappaStandardError).toBeCloseTo(0.3282285483, 9);
    expect(result.truePositiveRate).toBeCloseTo(6 / 7, 12);
    expect(result.falsePassRate).toBeCloseTo(2 / 3, 12);
    expect(result.abstained).toBe(2);
    expect(result.abstentionRate).toBeCloseTo(2 / 12, 12);
  });

  it("reports kappa as null when chance agreement is total, instead of dividing by zero", () => {
    const result = computeCalibration(pairs({ tp: 5, fp: 0, fn: 0, tn: 0 }));
    expect(result.agreement).toBe(1);
    expect(result.kappa).toBeNull();
    expect(result.kappaStandardError).toBeNull();
    expect(result.truePositiveRate).toBe(1);
    // No ground truth fail at all: the false pass rate has no denominator.
    expect(result.falsePassRate).toBeNull();
  });

  it("reports null figures and a zero count when nothing could be paired", () => {
    const result = computeCalibration([]);
    expect(result.n).toBe(0);
    expect(result.agreement).toBeNull();
    expect(result.kappa).toBeNull();
    expect(result.abstentionRate).toBeNull();
  });

  it("gives every abstention to the abstention rate when the judge abstained on all pairs", () => {
    const result = computeCalibration(pairs({ tp: 0, fp: 0, fn: 0, tn: 0, abstain: 3 }));
    expect(result.n).toBe(0);
    expect(result.abstentionRate).toBe(1);
    expect(result.agreement).toBeNull();
  });
});

describe("classifyJudgeVerdict", () => {
  const labels = { pass: ["pass"], fail: ["fail"] };

  it("reads abstain as an abstention, whatever the mapping", () => {
    expect(classifyJudgeVerdict("abstain", labels)).toBe("abstain");
  });

  it("maps the configured labels and leaves any other label unmapped", () => {
    expect(classifyJudgeVerdict("pass", labels)).toBe("pass");
    expect(classifyJudgeVerdict("fail", labels)).toBe("fail");
    expect(classifyJudgeVerdict("maybe", labels)).toBeNull();
    expect(classifyJudgeVerdict(null, labels)).toBeNull();
  });
});

describe("pairVerdicts", () => {
  const mapping = { pass: ["up"], fail: ["down"] };
  const judgeLabels = { pass: ["pass"], fail: ["fail"] };

  it("pairs on the same span first, and a trace level label with the only verdict of its trace", () => {
    const out = pairVerdicts(
      [
        { traceId: "t1", spanId: "s1", label: "pass" },
        { traceId: "t2", spanId: "s2", label: "fail" },
      ],
      [
        { traceId: "t1", spanId: "s1", label: "up" },
        { traceId: "t2", spanId: "", label: "down" },
      ],
      judgeLabels,
      mapping,
    );
    expect(out.pairs).toEqual([
      { judge: "pass", truth: "pass" },
      { judge: "fail", truth: "fail" },
    ]);
    expect(out.excluded).toEqual({ noGroundTruth: 0, ambiguous: 0, unmappedJudge: 0, unmappedGroundTruth: 0 });
  });

  it("refuses to guess when a trace holds several verdicts and the label names no span of them", () => {
    const out = pairVerdicts(
      [
        { traceId: "t1", spanId: "a", label: "pass" },
        { traceId: "t1", spanId: "b", label: "fail" },
        { traceId: "t3", spanId: "c", label: "pass" },
      ],
      [{ traceId: "t1", spanId: "", label: "up" }],
      judgeLabels,
      mapping,
    );
    expect(out.pairs).toEqual([]);
    expect(out.excluded).toEqual({ noGroundTruth: 1, ambiguous: 2, unmappedJudge: 0, unmappedGroundTruth: 0 });
  });

  it("counts labels outside either mapping instead of reading them as a fail", () => {
    const out = pairVerdicts(
      [
        { traceId: "t1", spanId: "s1", label: "pass" },
        { traceId: "t2", spanId: "s2", label: "unsure" },
      ],
      [
        { traceId: "t1", spanId: "s1", label: "meh" },
        { traceId: "t2", spanId: "s2", label: "up" },
      ],
      judgeLabels,
      mapping,
    );
    expect(out.pairs).toEqual([]);
    expect(out.excluded).toEqual({ noGroundTruth: 0, ambiguous: 0, unmappedJudge: 1, unmappedGroundTruth: 1 });
  });

  it("keeps an abstention paired so the abstention rate counts it", () => {
    const out = pairVerdicts(
      [{ traceId: "t1", spanId: "s1", label: "abstain" }],
      [{ traceId: "t1", spanId: "s1", label: "down" }],
      judgeLabels,
      mapping,
    );
    expect(out.pairs).toEqual([{ judge: "abstain", truth: "fail" }]);
  });
});

describe("pairVerdicts with a truth resolution", () => {
  // A pass that was sent back (t1) and released later (t2): two truth labels on one trace, on spans
  // other than the one the judge scored.
  const mapping = { pass: ["released"], fail: ["sent_back"] };
  const judgeLabels = { pass: ["pass"], fail: ["fail"] };
  const judge = [{ traceId: "t1", spanId: "pass-span", label: "pass" }];
  const truth = [
    { traceId: "t1", spanId: "outcome-1", label: "sent_back", at: "1000" },
    { traceId: "t1", spanId: "outcome-2", label: "released", at: "2000" },
  ];
  const none = { noGroundTruth: 0, ambiguous: 0, unmappedJudge: 0, unmappedGroundTruth: 0 };

  it("pairs the trace as a fail under worst, since a label that means fail wins over one that means pass", () => {
    const out = pairVerdicts(judge, truth, judgeLabels, mapping, "worst");
    expect(out.pairs).toEqual([{ judge: "pass", truth: "fail" }]);
    expect(out.excluded).toEqual(none);
    expect(out.pairedBy).toEqual({ sameSpan: 0, single: 0, latest: 0, worst: 1 });
  });

  it("pairs the trace as a pass under latest, the label on the span with the latest time", () => {
    const out = pairVerdicts(judge, truth, judgeLabels, mapping, "latest");
    expect(out.pairs).toEqual([{ judge: "pass", truth: "pass" }]);
    expect(out.excluded).toEqual(none);
    expect(out.pairedBy).toEqual({ sameSpan: 0, single: 0, latest: 1, worst: 0 });
  });

  it("excludes the trace under single, which is also the default", () => {
    for (const out of [pairVerdicts(judge, truth, judgeLabels, mapping, "single"), pairVerdicts(judge, truth, judgeLabels, mapping)]) {
      expect(out.pairs).toEqual([]);
      expect(out.excluded).toEqual({ ...none, ambiguous: 1 });
      expect(out.pairedBy).toEqual({ sameSpan: 0, single: 0, latest: 0, worst: 0 });
    }
  });

  it("reads the time as a nanosecond count, not as text, so a shorter number is earlier", () => {
    const rows = [
      { traceId: "t1", spanId: "outcome-1", label: "released", at: "999" },
      { traceId: "t1", spanId: "outcome-2", label: "sent_back", at: "1000" },
    ];
    expect(pairVerdicts(judge, rows, judgeLabels, mapping, "latest").pairs).toEqual([{ judge: "pass", truth: "fail" }]);
  });

  it("lets worst pass over a label in neither side of the mapping instead of reading it as a fail", () => {
    const rows = [
      { traceId: "t1", spanId: "outcome-1", label: "released", at: "1000" },
      { traceId: "t1", spanId: "outcome-2", label: "unknown_outcome", at: "2000" },
    ];
    expect(pairVerdicts(judge, rows, judgeLabels, mapping, "worst").pairs).toEqual([{ judge: "pass", truth: "pass" }]);
    const latest = pairVerdicts(judge, rows, judgeLabels, mapping, "latest");
    expect(latest.pairs).toEqual([]);
    expect(latest.excluded).toEqual({ ...none, unmappedGroundTruth: 1 });
  });

  it("still pairs on the same span first and still counts a trace with no ground truth", () => {
    const out = pairVerdicts(
      [
        { traceId: "t1", spanId: "outcome-1", label: "pass" },
        { traceId: "t9", spanId: "x", label: "pass" },
      ],
      truth,
      judgeLabels,
      mapping,
      "latest",
    );
    expect(out.pairs).toEqual([{ judge: "pass", truth: "fail" }]);
    expect(out.excluded).toEqual({ ...none, noGroundTruth: 1 });
    expect(out.pairedBy).toEqual({ sameSpan: 1, single: 0, latest: 0, worst: 0 });
  });

  it("never resolves a trace that holds several verdicts of the evaluator", () => {
    const out = pairVerdicts(
      [
        { traceId: "t1", spanId: "a", label: "pass" },
        { traceId: "t1", spanId: "b", label: "pass" },
      ],
      truth,
      judgeLabels,
      mapping,
      "worst",
    );
    expect(out.pairs).toEqual([]);
    expect(out.excluded).toEqual({ ...none, ambiguous: 2 });
  });
});

describe("calibrationRequestSchema", () => {
  const base = {
    from: "2026-12-01T00:00:00.000Z",
    to: "2026-12-02T00:00:00.000Z",
    groundTruth: { source: "annotation", name: "feedback" },
    mapping: { pass: ["up"], fail: ["down"] },
  };

  it("accepts an annotation or a span evaluation source", () => {
    expect(calibrationRequestSchema.safeParse(base).success).toBe(true);
    expect(
      calibrationRequestSchema.safeParse({ ...base, groundTruth: { source: "span_evaluation", name: "outcome" } }).success,
    ).toBe(true);
  });

  it("accepts the labeling queue's resolutions as the source, and refuses a field it does not read", () => {
    expect(calibrationRequestSchema.safeParse({ ...base, groundTruth: { source: "labeling_queue" } }).success).toBe(true);
    expect(
      calibrationRequestSchema.safeParse({ ...base, groundTruth: { source: "labeling_queue", annotatorKind: "HUMAN" } })
        .success,
    ).toBe(false);
  });

  it("takes the review name of a labeling queue source, 1 to 128 characters (#134)", () => {
    const parsed = calibrationRequestSchema.safeParse({ ...base, groundTruth: { source: "labeling_queue", name: "judge_a" } });
    expect(parsed.success && parsed.data.groundTruth).toEqual({ source: "labeling_queue", name: "judge_a" });
    for (const name of ["", "x".repeat(129), 7]) {
      expect(calibrationRequestSchema.safeParse({ ...base, groundTruth: { source: "labeling_queue", name } }).success).toBe(false);
    }
  });

  it("takes single, latest or worst as the truth resolution, single by default", () => {
    const parsed = calibrationRequestSchema.safeParse(base);
    expect(parsed.success && parsed.data.truthResolution).toBe("single");
    for (const truthResolution of ["single", "latest", "worst"]) {
      const r = calibrationRequestSchema.safeParse({ ...base, truthResolution });
      expect(r.success && r.data.truthResolution).toBe(truthResolution);
    }
    expect(calibrationRequestSchema.safeParse({ ...base, truthResolution: "first" }).success).toBe(false);
  });

  it("refuses a period that ends before it starts", () => {
    expect(calibrationRequestSchema.safeParse({ ...base, from: base.to, to: base.from }).success).toBe(false);
  });

  it("refuses a label mapped to both pass and fail", () => {
    expect(calibrationRequestSchema.safeParse({ ...base, mapping: { pass: ["up"], fail: ["up"] } }).success).toBe(false);
  });

  it("refuses abstain as a ground truth label, since ground truth does not abstain", () => {
    expect(calibrationRequestSchema.safeParse({ ...base, mapping: { pass: ["abstain"], fail: ["down"] } }).success).toBe(false);
  });
});

describe("promptHash", () => {
  it("is the sha256 of the prompt, so two runs of one prompt compare equal", () => {
    // printf 'judge this' | sha256sum
    expect(promptHash("judge this")).toBe("sha256:8a8cbf41cb674ba4f9c24ab42d6d0c1ecfecc0cfd0adeb2e8bc5abfe23836c19");
    expect(promptHash("judge this")).not.toBe(promptHash("judge that"));
  });
});

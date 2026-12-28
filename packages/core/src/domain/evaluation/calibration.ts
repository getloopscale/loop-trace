/**
 * Calibration of an evaluator against ground truth: how far its verdicts can be trusted.
 *
 * The evaluator's verdicts (`span_evaluations` rows named after it) are paired with labels from a
 * ground truth source over a period: human annotations, or a named `eval.<name>.label` the
 * customer sent on its spans (an outcome it knows). The caller says which ground truth labels mean
 * pass and which mean fail; a label in neither is counted and left out, never read as a fail.
 *
 * A judge's `abstain` is its own verdict: it is paired, counted in the abstention rate, and left
 * out of every other figure, so a judge that abstains on the hard cases cannot buy a better kappa.
 *
 * Everything here is pure. The repository reads the rows, this module decides.
 */
import { createHash } from "node:crypto";

import { z } from "zod";

import { ABSTAIN_LABEL } from "./evaluator.js";

export type JudgeOutcome = "pass" | "fail" | "abstain";
export type TruthOutcome = "pass" | "fail";

export interface CalibrationPair {
  judge: JudgeOutcome;
  truth: TruthOutcome;
}

/** Rows are the judge, columns the ground truth; "pass" is the positive class. */
export interface ConfusionMatrix {
  /** Judge pass, truth pass. */
  truePass: number;
  /** Judge pass, truth fail: the error that lets bad work through. */
  falsePass: number;
  /** Judge fail, truth pass. */
  falseFail: number;
  /** Judge fail, truth fail. */
  trueFail: number;
}

export interface CalibrationFigures {
  /** Pairs where both sides decided pass or fail. The denominator of every figure below but the abstention rate. */
  n: number;
  /** Pairs where the judge abstained. */
  abstained: number;
  confusion: ConfusionMatrix;
  /** Observed agreement, (truePass + trueFail) / n. */
  agreement: number | null;
  /** Cohen's kappa. Null when n is 0 or chance agreement is total (the statistic is undefined). */
  kappa: number | null;
  /** Large sample standard error of kappa (Fleiss, Cohen and Everitt, 1969). */
  kappaStandardError: number | null;
  /** truePass / (truePass + falseFail): of the work that was good, the share the judge passed. */
  truePositiveRate: number | null;
  /** falsePass / (falsePass + trueFail): of the work that was bad, the share the judge passed. */
  falsePassRate: number | null;
  /** abstained / (abstained + n). */
  abstentionRate: number | null;
}

const ratio = (num: number, den: number): number | null => (den > 0 ? num / den : null);

/**
 * Agreement, Cohen's kappa with its standard error, the true positive and false pass rates and the
 * abstention rate of a set of pairs.
 *
 * The standard error is the non-null asymptotic one of Fleiss, Cohen and Everitt (1969), the form
 * meant for a confidence interval around an observed kappa:
 *
 *   var = [ sum_i p_ii (1 - (p_i. + p_.i)(1 - k))^2
 *         + (1 - k)^2 sum_{i != j} p_ij (p_.i + p_j.)^2
 *         - (k - pe (1 - k))^2 ] / (n (1 - pe)^2)
 */
export function computeCalibration(pairs: readonly CalibrationPair[]): CalibrationFigures {
  const confusion: ConfusionMatrix = { truePass: 0, falsePass: 0, falseFail: 0, trueFail: 0 };
  let abstained = 0;
  for (const { judge, truth } of pairs) {
    if (judge === "abstain") abstained += 1;
    else if (judge === "pass" && truth === "pass") confusion.truePass += 1;
    else if (judge === "pass") confusion.falsePass += 1;
    else if (truth === "pass") confusion.falseFail += 1;
    else confusion.trueFail += 1;
  }
  const { truePass, falsePass, falseFail, trueFail } = confusion;
  const n = truePass + falsePass + falseFail + trueFail;
  const base = {
    n,
    abstained,
    confusion,
    truePositiveRate: ratio(truePass, truePass + falseFail),
    falsePassRate: ratio(falsePass, falsePass + trueFail),
    abstentionRate: ratio(abstained, abstained + n),
  };
  if (n === 0) return { ...base, agreement: null, kappa: null, kappaStandardError: null };

  // p[i][j]: i is the judge, j the truth; index 0 is pass, 1 is fail.
  const p = [
    [truePass / n, falsePass / n],
    [falseFail / n, trueFail / n],
  ] as const;
  const row = [p[0][0] + p[0][1], p[1][0] + p[1][1]] as const;
  const col = [p[0][0] + p[1][0], p[0][1] + p[1][1]] as const;
  const po = p[0][0] + p[1][1];
  const pe = row[0] * col[0] + row[1] * col[1];
  if (1 - pe <= Number.EPSILON) return { ...base, agreement: po, kappa: null, kappaStandardError: null };

  const kappa = (po - pe) / (1 - pe);
  const q = 1 - kappa;
  let diagonal = 0;
  let offDiagonal = 0;
  for (let i = 0; i < 2; i += 1) {
    diagonal += p[i]![i]! * (1 - (row[i]! + col[i]!) * q) ** 2;
    for (let j = 0; j < 2; j += 1) {
      if (i !== j) offDiagonal += p[i]![j]! * (col[i]! + row[j]!) ** 2;
    }
  }
  const variance = (diagonal + q * q * offDiagonal - (kappa - pe * q) ** 2) / (n * (1 - pe) ** 2);
  // A rounding residue may leave a tiny negative variance on a perfect matrix: that is zero.
  const kappaStandardError = Math.sqrt(Math.max(0, variance));
  return { ...base, agreement: po, kappa, kappaStandardError };
}

/** Which labels mean pass and which mean fail. */
export interface LabelMapping {
  pass: string[];
  fail: string[];
}

/** A judge verdict read as pass, fail or abstain; null for a label the mapping does not name. */
export function classifyJudgeVerdict(label: string | null, labels: LabelMapping): JudgeOutcome | null {
  if (label === ABSTAIN_LABEL) return "abstain";
  if (label === null) return null;
  if (labels.pass.includes(label)) return "pass";
  if (labels.fail.includes(label)) return "fail";
  return null;
}

function classifyTruth(label: string | null, mapping: LabelMapping): TruthOutcome | null {
  if (label === null) return null;
  if (mapping.pass.includes(label)) return "pass";
  if (mapping.fail.includes(label)) return "fail";
  return null;
}

/** A labelled row of either side. `spanId` is "" for a label on a whole trace. */
export interface LabelledRow {
  traceId: string;
  spanId: string;
  label: string | null;
}

export interface PairingExclusions {
  /** Judge verdicts whose trace carries no ground truth label. */
  noGroundTruth: number;
  /** Judge verdicts in a trace with ground truth that names none of them, when the trace holds several. */
  ambiguous: number;
  /** Paired judge verdicts with a label that is neither pass, fail nor abstain. */
  unmappedJudge: number;
  /** Paired ground truth labels in neither side of the mapping. */
  unmappedGroundTruth: number;
}

/**
 * Pairs each judge verdict with its ground truth. A label on the same span wins; otherwise a trace
 * whose only verdict and only ground truth label are on different spans (or the label is on the
 * whole trace) pairs the two. Any other case is not guessed: it is counted as ambiguous.
 */
export function pairVerdicts(
  judgeRows: readonly LabelledRow[],
  truthRows: readonly LabelledRow[],
  judgeLabels: LabelMapping,
  mapping: LabelMapping,
): { pairs: CalibrationPair[]; excluded: PairingExclusions } {
  const truthByTrace = new Map<string, LabelledRow[]>();
  for (const row of truthRows) {
    const list = truthByTrace.get(row.traceId) ?? [];
    list.push(row);
    truthByTrace.set(row.traceId, list);
  }
  const judgeCount = new Map<string, number>();
  for (const row of judgeRows) judgeCount.set(row.traceId, (judgeCount.get(row.traceId) ?? 0) + 1);

  const excluded: PairingExclusions = { noGroundTruth: 0, ambiguous: 0, unmappedJudge: 0, unmappedGroundTruth: 0 };
  const pairs: CalibrationPair[] = [];
  for (const row of judgeRows) {
    const candidates = truthByTrace.get(row.traceId);
    if (candidates === undefined) {
      excluded.noGroundTruth += 1;
      continue;
    }
    const sameSpan = candidates.find((t) => t.spanId === row.spanId);
    const truthRow =
      sameSpan ?? (candidates.length === 1 && judgeCount.get(row.traceId) === 1 ? candidates[0] : undefined);
    if (truthRow === undefined) {
      excluded.ambiguous += 1;
      continue;
    }
    const judge = classifyJudgeVerdict(row.label, judgeLabels);
    const truth = classifyTruth(truthRow.label, mapping);
    if (judge === null) excluded.unmappedJudge += 1;
    if (truth === null) excluded.unmappedGroundTruth += 1;
    if (judge !== null && truth !== null) pairs.push({ judge, truth });
  }
  return { pairs, excluded };
}

/** The hash a calibration records of the judge's prompt, so two runs say whether they judged alike. */
export function promptHash(prompt: string): string {
  return `sha256:${createHash("sha256").update(prompt, "utf8").digest("hex")}`;
}

const labelList = z.array(z.string().min(1).max(256)).min(1).max(32);

const labelMappingSchema = z
  .object({ pass: labelList, fail: labelList })
  .strict()
  .refine((m) => !m.pass.some((l) => m.fail.includes(l)), { message: "a label cannot mean both pass and fail" });

/** The body of `POST /v1/evaluators/:id/calibrations`. */
export const calibrationRequestSchema = z
  .object({
    /** Period over the trace's start time, `from` inclusive, `to` exclusive. */
    from: z.string().datetime({ offset: true }),
    to: z.string().datetime({ offset: true }),
    groundTruth: z.discriminatedUnion("source", [
      z
        .object({
          source: z.literal("annotation"),
          name: z.string().min(1).max(128),
          /** The annotation channel author; defaults to HUMAN. */
          annotatorKind: z.string().min(1).max(64).optional(),
        })
        .strict(),
      z
        .object({
          source: z.literal("span_evaluation"),
          /** `<name>` of the `eval.<name>.label` attribute the customer sends. */
          name: z.string().min(1).max(128),
        })
        .strict(),
    ]),
    /** Ground truth labels that mean pass and fail. */
    mapping: labelMappingSchema.refine(
      (m) => !m.pass.includes(ABSTAIN_LABEL) && !m.fail.includes(ABSTAIN_LABEL),
      { message: "ground truth does not abstain" },
    ),
    /** Judge labels that mean pass and fail; defaults to the evaluator's pass and fail labels. */
    judgeLabels: labelMappingSchema.optional(),
  })
  .strict()
  .refine((r) => Date.parse(r.from) < Date.parse(r.to), { message: "from must be before to", path: ["to"] });

export type CalibrationRequest = z.infer<typeof calibrationRequestSchema>;
export type GroundTruthSource = CalibrationRequest["groundTruth"];

/** A stored calibration run, as the API returns it. */
export const calibrationRecordSchema = z
  .object({
    id: z.string(),
    evaluatorId: z.string(),
    evaluatorName: z.string(),
    createdAt: z.string(),
    from: z.string(),
    to: z.string(),
    groundTruth: z.union([
      z.object({ source: z.literal("annotation"), name: z.string(), annotatorKind: z.string() }).strict(),
      z.object({ source: z.literal("span_evaluation"), name: z.string() }).strict(),
    ]),
    mapping: z.object({ pass: z.array(z.string()), fail: z.array(z.string()) }).strict(),
    judgeLabels: z.object({ pass: z.array(z.string()), fail: z.array(z.string()) }).strict(),
    /** The model the evaluator calls, or null for a rule evaluator or a judge with no model known. */
    judgeModel: z.string().nullable(),
    /** `sha256:<hex>` of the judge prompt, or null for a rule evaluator. */
    promptHash: z.string().nullable(),
    n: z.number().int().nonnegative(),
    abstained: z.number().int().nonnegative(),
    confusion: z
      .object({
        truePass: z.number().int().nonnegative(),
        falsePass: z.number().int().nonnegative(),
        falseFail: z.number().int().nonnegative(),
        trueFail: z.number().int().nonnegative(),
      })
      .strict(),
    agreement: z.number().nullable(),
    kappa: z.number().nullable(),
    kappaStandardError: z.number().nullable(),
    truePositiveRate: z.number().nullable(),
    falsePassRate: z.number().nullable(),
    abstentionRate: z.number().nullable(),
    excluded: z
      .object({
        noGroundTruth: z.number().int().nonnegative(),
        ambiguous: z.number().int().nonnegative(),
        unmappedJudge: z.number().int().nonnegative(),
        unmappedGroundTruth: z.number().int().nonnegative(),
      })
      .strict(),
    /** True when the period held more verdicts than one calibration reads; the figures cover the first ones. */
    truncated: z.boolean(),
  })
  .strict();

export type CalibrationRecord = z.infer<typeof calibrationRecordSchema>;

export const calibrationsListResponseSchema = z
  .object({ calibrations: z.array(calibrationRecordSchema) })
  .strict();

/** What a calibration run stores, before the database gives it an id and a time. */
export type NewCalibration = Omit<CalibrationRecord, "id" | "createdAt">;

/** The most verdicts one calibration reads, so a long period cannot hold a request for minutes. */
export const MAX_CALIBRATION_VERDICTS = 20_000;

/** Persistence port for calibration runs and the rows they read. Every method is workspace scoped. */
export interface CalibrationRepository {
  /**
   * The evaluator's verdicts and the ground truth labels on traces that started in [from, to), at
   * most `limit` verdicts (`truncated` when there were more).
   */
  loadCalibrationRows(
    workspaceId: string,
    evaluatorName: string,
    groundTruth: GroundTruthSource,
    from: Date,
    to: Date,
    limit: number,
  ): Promise<{ judgeRows: LabelledRow[]; truthRows: LabelledRow[]; truncated: boolean }>;
  saveCalibration(workspaceId: string, run: NewCalibration): Promise<CalibrationRecord>;
  /** Newest first. */
  listCalibrations(workspaceId: string, evaluatorId: string): Promise<CalibrationRecord[]>;
}

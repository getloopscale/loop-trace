/**
 * What a judge answers, and the seam a judge sits behind. A leaf module: the metric catalog reads
 * these without importing the evaluator definitions or the judge client, both of which import the
 * catalog.
 */

/**
 * The label a judge answers when it cannot tell (#74). Stored like any verdict, it counts in no
 * pass rate and in no calibration figure but the abstention rate.
 */
export const ABSTAIN_LABEL = "abstain";

/** A verdict — exactly the shape `span_evaluations` stores (minus `name`). */
export interface Verdict {
  score?: number;
  label?: string;
  explanation?: string;
  /** `sha256:<hex>` of the prompt the judge was given, on a verdict a judge wrote (#77). */
  promptHash?: string;
  /** What the call that produced the verdict cost, in USD, when the provider reported its usage. */
  costUsd?: number;
  /** The model the judge called, when the server knows it (#105). The engine sets it, never a judge. */
  judgeModel?: string;
}

/** The seam the engine depends on (DIP — real impl or a test stub). */
export interface JudgeClient {
  /** Returns a Verdict or THROWS JudgeError. */
  judge(prompt: string, spanIO: string): Promise<Verdict>;
}

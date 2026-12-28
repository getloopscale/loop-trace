/**
 * Deterministic comparisons of an answer with a reference text (#77). No model call: each is a
 * pure function of the two strings, with a score in [0, 1].
 *
 * Word metrics (ROUGE-L, BLEU) read {@link metricTokens}: lowercased runs of letters and digits.
 * chrF reads characters, case kept, whitespace dropped, as chrF does. These are close to the usual
 * library numbers but not byte-identical to them: `rouge_score` stems nothing here, and BLEU uses
 * these tokens rather than the sacrebleu 13a tokenizer.
 *
 * For ROUGE-L, BLEU and chrF, an empty side scores 0 and two empty sides score 1: there is nothing
 * to have missed.
 */

const TOKEN = /[\p{L}\p{N}]+/gu;

/** Lowercased runs of letters and digits; punctuation and whitespace separate tokens. */
export function metricTokens(text: string): string[] {
  return text.toLowerCase().match(TOKEN) ?? [];
}

/** 1 when the answer is the reference, surrounding whitespace aside; 0 otherwise. Case counts. */
export function exactMatch(answer: string, reference: string): number {
  return answer.trim() === reference.trim() ? 1 : 0;
}

/** The score when at least one side is empty, or null when both have something. */
function emptySide(a: readonly unknown[], b: readonly unknown[]): number | null {
  if (a.length === 0 && b.length === 0) return 1;
  if (a.length === 0 || b.length === 0) return 0;
  return null;
}

function lcsLength(a: readonly string[], b: readonly string[]): number {
  let prev = new Array<number>(b.length + 1).fill(0);
  for (const x of a) {
    const row = new Array<number>(b.length + 1).fill(0);
    for (let j = 0; j < b.length; j += 1) {
      row[j + 1] = x === b[j] ? prev[j]! + 1 : Math.max(prev[j + 1]!, row[j]!);
    }
    prev = row;
  }
  return prev[b.length]!;
}

/** ROUGE-L: the F1 of the longest common token subsequence (precision over the candidate). */
export function rougeL(candidate: string, reference: string): number {
  const c = metricTokens(candidate);
  const r = metricTokens(reference);
  const empty = emptySide(c, r);
  if (empty !== null) return empty;
  const lcs = lcsLength(c, r);
  if (lcs === 0) return 0;
  const precision = lcs / c.length;
  const recall = lcs / r.length;
  return (2 * precision * recall) / (precision + recall);
}

function ngramCounts<T>(items: readonly T[], n: number, key: (slice: readonly T[]) => string): Map<string, number> {
  const counts = new Map<string, number>();
  for (let i = 0; i + n <= items.length; i += 1) {
    const k = key(items.slice(i, i + n));
    counts.set(k, (counts.get(k) ?? 0) + 1);
  }
  return counts;
}

/** Matches of candidate n-grams, each clipped to its count in the reference. */
function clippedMatches(candidate: Map<string, number>, reference: Map<string, number>): number {
  let matched = 0;
  for (const [gram, count] of candidate) matched += Math.min(count, reference.get(gram) ?? 0);
  return matched;
}

const BLEU_MAX_ORDER = 4;
const wordKey = (slice: readonly string[]): string => slice.join("\u0000");

/**
 * Sentence BLEU-4: the geometric mean of the clipped n-gram precisions, times the brevity penalty
 * `exp(1 - r/c)` when the candidate is shorter than the reference. Orders longer than the
 * candidate are left out (effective order), and an order with no match is smoothed the way
 * sacrebleu's `exp` method does: the k-th such order counts `1 / (2^k * n-grams)`. No unigram in
 * common scores 0.
 */
export function bleu(candidate: string, reference: string): number {
  const c = metricTokens(candidate);
  const r = metricTokens(reference);
  const empty = emptySide(c, r);
  if (empty !== null) return empty;
  const orders = Math.min(BLEU_MAX_ORDER, c.length);
  let logSum = 0;
  let smoothing = 1;
  for (let n = 1; n <= orders; n += 1) {
    const cand = ngramCounts(c, n, wordKey);
    const total = c.length - n + 1;
    const matched = clippedMatches(cand, ngramCounts(r, n, wordKey));
    if (matched === 0) {
      if (n === 1) return 0;
      smoothing *= 2;
      logSum += Math.log(1 / (smoothing * total));
    } else {
      logSum += Math.log(matched / total);
    }
  }
  const brevity = c.length >= r.length ? 1 : Math.exp(1 - r.length / c.length);
  return brevity * Math.exp(logSum / orders);
}

const CHRF_MAX_ORDER = 6;
const CHRF_BETA = 2;
const charKey = (slice: readonly string[]): string => slice.join("");

/**
 * chrF (Popovic 2015): character n-grams of orders 1 to 6, whitespace removed. Precision and
 * recall are each averaged over the orders both sides have n-grams of, then combined as F-beta
 * with beta 2, so recall weighs twice as much as precision.
 */
export function chrf(candidate: string, reference: string): number {
  const c = Array.from(candidate.replace(/\s+/gu, ""));
  const r = Array.from(reference.replace(/\s+/gu, ""));
  const empty = emptySide(c, r);
  if (empty !== null) return empty;
  const orders = Math.min(CHRF_MAX_ORDER, c.length, r.length);
  let precisionSum = 0;
  let recallSum = 0;
  for (let n = 1; n <= orders; n += 1) {
    const matched = clippedMatches(ngramCounts(c, n, charKey), ngramCounts(r, n, charKey));
    precisionSum += matched / (c.length - n + 1);
    recallSum += matched / (r.length - n + 1);
  }
  const precision = precisionSum / orders;
  const recall = recallSum / orders;
  if (precision + recall === 0) return 0;
  const b2 = CHRF_BETA * CHRF_BETA;
  return ((1 + b2) * precision * recall) / (b2 * precision + recall);
}

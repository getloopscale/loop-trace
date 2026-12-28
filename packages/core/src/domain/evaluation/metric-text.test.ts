import { describe, expect, it } from "vitest";

import { bleu, chrf, exactMatch, metricTokens, rougeL } from "./metric-text.js";

describe("deterministic text metrics (#77)", () => {
  it("tokenizes on anything that is not a letter or a digit, lowercased", () => {
    expect(metricTokens("The cat, sat; on THE mat!")).toEqual(["the", "cat", "sat", "on", "the", "mat"]);
    expect(metricTokens("   ")).toEqual([]);
  });

  it("exact match is 1 only for the same text, surrounding whitespace aside", () => {
    expect(exactMatch("Paris", "Paris")).toBe(1);
    expect(exactMatch("  Paris\n", "Paris")).toBe(1);
    expect(exactMatch("paris", "Paris")).toBe(0);
    expect(exactMatch("Paris, France", "Paris")).toBe(0);
  });

  it("ROUGE-L is the F1 of the longest common subsequence of tokens", () => {
    // LCS("the cat on the mat", "the cat sat on the mat") = 5 tokens.
    // P = 5/5, R = 5/6, F1 = 2 * 1 * 5/6 / (1 + 5/6) = 10/11.
    expect(rougeL("the cat on the mat", "the cat sat on the mat")).toBeCloseTo(10 / 11, 12);
    // LCS("a b c d", "a c e") = "a c": P = 2/4, R = 2/3, F1 = 2 * 1/2 * 2/3 / (1/2 + 2/3) = 4/7.
    expect(rougeL("a b c d", "a c e")).toBeCloseTo(4 / 7, 12);
    expect(rougeL("same words here", "Same words, here.")).toBe(1);
    expect(rougeL("nothing shared", "other text")).toBe(0);
  });

  it("BLEU-4 is the geometric mean of clipped n-gram precisions times the brevity penalty", () => {
    // Candidate and reference both 6 tokens (BP = 1). Clipped precisions:
    // 1-grams 5/6, 2-grams 3/5, 3-grams 2/4, 4-grams 1/3. BLEU = (5/6 * 3/5 * 1/2 * 1/3)^(1/4) = (1/12)^(1/4).
    expect(bleu("the cat sat on the mat", "the cat sat on a mat")).toBeCloseTo((1 / 12) ** 0.25, 12);
    // Two tokens: orders 1 and 2 only. p1 = 1/2; p2 has no match, smoothed to 1/(2 * 1) = 1/2. BLEU = 1/2.
    expect(bleu("the cat", "the dog")).toBeCloseTo(0.5, 12);
    // Brevity: candidate "the cat" (2) against "the cat sat on" (4): p1 = p2 = 1, BP = exp(1 - 4/2) = e^-1.
    expect(bleu("the cat", "the cat sat on")).toBeCloseTo(Math.exp(-1), 12);
    expect(bleu("a b c d e", "a b c d e")).toBe(1);
    expect(bleu("x y", "a b")).toBe(0);
  });

  it("chrF is the F2 of character n-gram precision and recall averaged over orders 1 to 6", () => {
    // "abc" against "abd": n=1 P=R=2/3, n=2 P=R=1/2, n=3 P=R=0, no longer n-grams.
    // P = R = (2/3 + 1/2 + 0) / 3 = 7/18, so F2 = 7/18.
    expect(chrf("abc", "abd")).toBeCloseTo(7 / 18, 12);
    // "ab" against "abc": n=1 P=1 R=2/3, n=2 P=1 R=1/2; the candidate has no 3-gram.
    // P = 1, R = 7/12, F2 = 5PR / (4P + R) = (35/12) / (55/12) = 7/11.
    expect(chrf("ab", "abc")).toBeCloseTo(7 / 11, 12);
    // Whitespace is not part of a character n-gram.
    expect(chrf("a b c", "abc")).toBe(1);
    expect(chrf("xyz", "abc")).toBe(0);
  });

  it("an empty side scores 0, and two empty sides score 1", () => {
    for (const metric of [rougeL, bleu, chrf]) {
      expect(metric("", "text")).toBe(0);
      expect(metric("text", "")).toBe(0);
      expect(metric("", "  ")).toBe(1);
    }
    expect(exactMatch("", "")).toBe(1);
  });
});

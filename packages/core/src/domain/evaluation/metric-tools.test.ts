import { describe, expect, it } from "vitest";

import { toolCallAccuracy, toolCallF1, type ToolCall } from "./metric-tools.js";

const calls = (...names: string[]): ToolCall[] => names.map((name) => ({ name }));

describe("tool call metrics (#77)", () => {
  it("Tool Call F1 of [a, b, c] against the reference [a, c, d] is 2/3", () => {
    // Matched a and c: precision 2/3, recall 2/3, F1 2/3.
    expect(toolCallF1(calls("a", "b", "c"), calls("a", "c", "d"))).toBeCloseTo(2 / 3, 12);
  });

  it("Tool Call F1 counts a repeated call once per reference call", () => {
    // [a, a, b] against [a, b]: 2 matched, precision 2/3, recall 1, F1 = 2 * 2/3 / (5/3) = 4/5.
    expect(toolCallF1(calls("a", "a", "b"), calls("a", "b"))).toBeCloseTo(4 / 5, 12);
  });

  it("Tool Call F1 ignores the order of the calls", () => {
    expect(toolCallF1(calls("c", "a"), calls("a", "c"))).toBe(1);
  });

  it("Tool Call Accuracy is the share of reference calls made in the reference order", () => {
    // Longest common subsequence of [a, b, c] and [a, c, d] is [a, c]: 2 of 3 reference calls.
    expect(toolCallAccuracy(calls("a", "b", "c"), calls("a", "c", "d"))).toBeCloseTo(2 / 3, 12);
    // Same calls, wrong order: only one of them keeps the reference order.
    expect(toolCallAccuracy(calls("c", "a"), calls("a", "c"))).toBe(0.5);
    // An extra call that is not in the reference costs nothing here (F1 counts it).
    expect(toolCallAccuracy(calls("a", "x", "c"), calls("a", "c"))).toBe(1);
  });

  it("a reference call with arguments matches only a call with the same arguments, key order aside", () => {
    const reference: ToolCall[] = [{ name: "search", arguments: { q: "paris", limit: 3 } }];
    expect(toolCallF1([{ name: "search", arguments: { limit: 3, q: "paris" } }], reference)).toBe(1);
    expect(toolCallF1([{ name: "search", arguments: { q: "rome", limit: 3 } }], reference)).toBe(0);
    expect(toolCallAccuracy([{ name: "search" }], reference)).toBe(0);
    // A reference call without arguments matches the name alone.
    expect(toolCallF1([{ name: "search", arguments: { q: "x" } }], calls("search"))).toBe(1);
  });

  it("no calls against an empty reference is a full score, and any other empty side is 0", () => {
    for (const metric of [toolCallF1, toolCallAccuracy]) {
      expect(metric([], [])).toBe(1);
      expect(metric(calls("a"), [])).toBe(0);
      expect(metric([], calls("a"))).toBe(0);
    }
  });
});

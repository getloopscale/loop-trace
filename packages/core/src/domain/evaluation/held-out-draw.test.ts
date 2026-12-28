import { describe, expect, it } from "vitest";

import { drawHeldOut, normalizeHeldOutSeed } from "./held-out-draw.js";

const ITEMS = Array.from({ length: 30 }, (_, i) => `case-${i}`);

describe("drawHeldOut", () => {
  it("draws the same items for the same seed and item set, in any input order", () => {
    const first = drawHeldOut(ITEMS, 5, "seed-a");
    const again = drawHeldOut([...ITEMS].reverse(), 5, "seed-a");
    expect(first).toHaveLength(5);
    expect(again).toEqual(first);
  });

  it("draws different items for different seeds", () => {
    expect(drawHeldOut(ITEMS, 5, "seed-a")).not.toEqual(drawHeldOut(ITEMS, 5, "seed-b"));
  });

  it("draws distinct items from the set", () => {
    const drawn = drawHeldOut(ITEMS, 10, "seed-a");
    expect(new Set(drawn).size).toBe(10);
    for (const id of drawn) expect(ITEMS).toContain(id);
  });

  it("keeps the earlier draw as the prefix of a larger one", () => {
    expect(drawHeldOut(ITEMS, 8, "seed-a").slice(0, 5)).toEqual(drawHeldOut(ITEMS, 5, "seed-a"));
  });

  it("refuses to draw more items than the set holds", () => {
    expect(() => drawHeldOut(ITEMS, 31, "seed-a")).toThrow(RangeError);
    expect(() => drawHeldOut(ITEMS, 0, "seed-a")).toThrow(RangeError);
  });
});

describe("normalizeHeldOutSeed", () => {
  it("takes a non-empty string or a non-negative integer", () => {
    expect(normalizeHeldOutSeed("  s1 ")).toBe("s1");
    expect(normalizeHeldOutSeed(42)).toBe("42");
  });

  it("refuses anything else", () => {
    for (const bad of ["", "   ", -1, 1.5, Number.NaN, null, undefined, {}, "x".repeat(129)]) {
      expect(normalizeHeldOutSeed(bad)).toBeNull();
    }
  });
});

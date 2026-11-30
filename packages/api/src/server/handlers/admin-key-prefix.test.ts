import { describe, expect, it } from "vitest";

import { newKey } from "./admin-keys.js";

describe("the masked prefix of a minted API key", () => {
  it("keeps two characters of the random part after the product prefix", () => {
    const { secret, prefix } = newKey();
    expect(prefix).toMatch(/^looptrace_live_.{2}$/);
    expect(secret.startsWith(prefix)).toBe(true);
  });

  it("differs between keys", () => {
    // 4096 possible two-character prefixes: 40 keys sharing a single one means the random part
    // was cut off, which is the defect this guards (every key showed `looptrace_li`).
    const prefixes = new Set(Array.from({ length: 40 }, () => newKey().prefix));
    expect(prefixes.size).toBeGreaterThan(1);
  });
});

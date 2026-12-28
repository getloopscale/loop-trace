import { createHash } from "node:crypto";

/**
 * The held-out draw of an experiment run. Each item is ranked by sha256(seed, item id) and the first
 * `count` are taken, so the draw depends only on the seed and the item set: the same seed over the
 * same dataset version draws the same items, in the same order, whatever order the store returned them.
 * A larger draw with the same seed extends a smaller one. PURE: hashing is the only work.
 */

export const HELD_OUT_SEED_MAX = 128;

/** A seed is a non-empty string (trimmed, at most 128 chars) or a non-negative integer; null otherwise. */
export function normalizeHeldOutSeed(raw: unknown): string | null {
  if (typeof raw === "number") {
    return Number.isSafeInteger(raw) && raw >= 0 ? String(raw) : null;
  }
  if (typeof raw !== "string") return null;
  const trimmed = raw.trim();
  if (trimmed.length === 0 || trimmed.length > HELD_OUT_SEED_MAX) return null;
  return trimmed;
}

function rank(seed: string, itemId: string): string {
  // NUL separates the two parts so ("a", "bc") and ("ab", "c") never hash the same input.
  return createHash("sha256").update(`${seed}\u0000${itemId}`).digest("hex");
}

/** Draw `count` distinct items. Throws RangeError when `count` is not in 1..itemIds.length. */
export function drawHeldOut(itemIds: readonly string[], count: number, seed: string): string[] {
  const unique = [...new Set(itemIds)];
  if (!Number.isSafeInteger(count) || count < 1 || count > unique.length) {
    throw new RangeError(`cannot draw ${count} held-out items from ${unique.length}`);
  }
  return unique
    .map((id) => ({ id, key: rank(seed, id) }))
    .sort((a, b) => (a.key < b.key ? -1 : a.key > b.key ? 1 : a.id < b.id ? -1 : 1))
    .slice(0, count)
    .map((r) => r.id);
}

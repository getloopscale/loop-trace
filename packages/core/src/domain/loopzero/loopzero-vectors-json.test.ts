/**
 * M124 (D3) — drift guard for the committed cross-language fixture `loopzero-vectors.json`.
 *
 * The JSON is a projection of the single TS source of truth `MAPPER_VECTORS`. A committed file
 * rots the moment `MAPPER_VECTORS` changes without regeneration, so this test re-derives the
 * projection in-memory and asserts it is byte-for-byte the committed artifact — making any
 * divergence a red build (blueprint D3). The Python (M124) / Go (M125) suites load the committed
 * JSON, so this guard is what lets them trust it.
 */
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { projectVectors } from "../../../scripts/export-loopzero-vectors.js";

const COMMITTED_PATH = fileURLToPath(new URL("./loopzero-vectors.json", import.meta.url));
const REGEN_HINT =
  "loopzero-vectors.json is stale — run `pnpm --filter @looptrace/core exec tsx scripts/export-loopzero-vectors.ts` to regenerate.";

describe("loopzero-vectors.json cross-language contract (M124 D3)", () => {
  it("test_committed_vectors_json_matches_mapper_vectors", () => {
    const committed: unknown = JSON.parse(readFileSync(COMMITTED_PATH, "utf8"));
    expect(committed, REGEN_HINT).toHaveLength(18);
    expect(committed, REGEN_HINT).toStrictEqual(projectVectors());
  });
});

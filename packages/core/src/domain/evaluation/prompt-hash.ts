import { createHash } from "node:crypto";

/**
 * The hash of a judge prompt, `sha256:<hex>`. A calibration run and a verdict record it, so two of
 * them say whether they were judged by the same instructions. A leaf module: the metric catalog and
 * the calibration both use it, and neither may import the other.
 */
export function promptHash(prompt: string): string {
  return `sha256:${createHash("sha256").update(prompt, "utf8").digest("hex")}`;
}

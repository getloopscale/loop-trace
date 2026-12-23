// `apk upgrade` in the runtime stage clears the Alpine CVEs fixed after node:22-alpine was built,
// but only when it runs. The shared build workflow builds with the GitHub Actions cache, and
// BuildKit served the upgrade layer from it: on 2026-12-18 the preprod preflight refused the image
// for busybox 1.37.0-r9 (CVE-2026-124747) while 1.38.0-r12 was published. OS_PATCH_RUN takes the
// run id of every publish, so the layer is rebuilt each time (getloopscale/loop-runtime#748).
import { readFileSync } from "node:fs";
import { resolve } from "node:path";

import { parse } from "yaml";
import { describe, expect, it } from "vitest";

const ROOT = resolve(__dirname, "../../../..");
const read = (path: string): string => readFileSync(resolve(ROOT, path), "utf8");

describe("the Alpine OS patch layer of the image", () => {
  it("is keyed by OS_PATCH_RUN in the runtime stage", () => {
    const stages = read("Dockerfile").split(/^FROM /m);
    const runtime = stages[stages.length - 1] ?? "";
    const arg = runtime.search(/^ARG OS_PATCH_RUN/m);
    const upgrade = runtime.search(/^RUN [^\n]*\$\{OS_PATCH_RUN\}[^\n]*apk upgrade --no-cache/m);
    expect(arg).toBeGreaterThan(-1);
    expect(upgrade).toBeGreaterThan(arg);
  });

  it("gets a new OS_PATCH_RUN on every publish", () => {
    const wf = parse(read(".github/workflows/publish.yml")) as {
      jobs: { image: { with: { build_args: string } } };
    };
    expect(wf.jobs.image.with.build_args).toContain(
      "OS_PATCH_RUN=${{ github.run_id }}-${{ github.run_attempt }}",
    );
  });
});

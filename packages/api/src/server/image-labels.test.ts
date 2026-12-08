// The shared build workflow leaves title, description and license to the Dockerfile
// (getloopscale/loop-runtime#385). Without them the image does not say what it is or what
// license it ships under (#45).
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";

const ROOT = resolve(__dirname, "../../../..");
const read = (path: string): string =>
  readFileSync(resolve(ROOT, path), "utf8");

describe("image labels the Dockerfile owns", () => {
  it("LICENSE is the proprietary license the label names", () => {
    expect(read("LICENSE").split("\n")[0]).toContain("Proprietary License");
  });

  it.each([
    'org.opencontainers.image.licenses="LicenseRef-Proprietary"',
    'org.opencontainers.image.title="looptrace"',
    "org.opencontainers.image.description=",
  ])("Dockerfile declares %s", (label) => {
    expect(read("Dockerfile")).toContain(label);
  });
});

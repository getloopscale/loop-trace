import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

import { describe, expect, it } from "vitest";

/**
 * The README "Configuration" table is where an operator learns which env vars the
 * server reads. The two auth switches are read in `index.ts` and change who can
 * call the API, so a deploy that never heard of them runs single-tenant with no
 * admin bootstrap. Pin them in the table, not just anywhere in the file.
 */
const README = fileURLToPath(new URL("../../../../README.md", import.meta.url));

function configurationSection(text: string): string {
  const start = text.indexOf("## Configuration");
  expect(start).toBeGreaterThanOrEqual(0);
  const next = text.indexOf("\n## ", start + 1);
  return next === -1 ? text.slice(start) : text.slice(start, next);
}

describe("README configuration table", () => {
  it.each(["LOOPTRACE_REQUIRE_CREDENTIAL", "LOOPTRACE_PLATFORM_ADMIN_BOOTSTRAP"])(
    "documents %s as a table row",
    (name) => {
      const section = configurationSection(readFileSync(README, "utf8"));
      expect(section).toMatch(new RegExp(`^\\| \`${name}\` \\|`, "m"));
    },
  );
});

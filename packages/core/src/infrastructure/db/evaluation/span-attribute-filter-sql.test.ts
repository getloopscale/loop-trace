import { describe, expect, it } from "vitest";

import { traceSatisfiesFilterSql } from "./span-attribute-filter-sql.js";

describe("the SQL of a span attribute filter", () => {
  it("tests the trace it is given, not only a verdict row", () => {
    const fragment = traceSatisfiesFilterSql("f.filter", { workspaceId: "tr.workspace_id", traceId: "tr.trace_id" });
    expect(fragment).toContain("s.workspace_id = tr.workspace_id");
    expect(fragment).toContain("s.trace_id = tr.trace_id");
    expect(fragment).not.toContain("se.");
  });

  it("tests the verdict row `se` by default, as the monitor queries join it", () => {
    const fragment = traceSatisfiesFilterSql("g.filter");
    expect(fragment).toContain("s.workspace_id = se.workspace_id AND s.trace_id = se.trace_id");
  });
});

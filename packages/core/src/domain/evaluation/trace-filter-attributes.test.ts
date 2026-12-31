import { describe, expect, it } from "vitest";

import { evaluatorSchema } from "./evaluator.js";
import { splitFilter, validateFilter } from "./trace-filter.js";

/**
 * An evaluator filter clause on a span attribute (#123): the clause a monitor filter takes
 * (#115), `{attribute, op: "eq" | "anyOf", value}`, beside the column clauses.
 */
describe("evaluator filter clauses on a span attribute", () => {
  const v2 = { attribute: "agent.version", op: "eq", value: "v2" };
  const roles = { attribute: "factory.role", op: "anyOf", value: ["builder", "reviewer"] };

  it("accepts an eq and an anyOf clause on a span attribute, beside a column clause", () => {
    expect(validateFilter([v2, roles, { column: "model", op: "eq", value: "claude" }])).toBeNull();
  });

  it("refuses an attribute key outside [A-Za-z0-9_.:-], naming the clause", () => {
    expect(validateFilter([{ attribute: "agent version", op: "eq", value: "v2" }])).toMatch(/filter\[0\].*attribute/);
    expect(validateFilter([{ attribute: "", op: "eq", value: "v2" }])).toMatch(/filter\[0\]/);
    expect(validateFilter([{ attribute: "a".repeat(129), op: "eq", value: "v2" }])).toMatch(/filter\[0\]/);
  });

  it("refuses an operator a span attribute clause does not have", () => {
    expect(validateFilter([{ attribute: "agent.version", op: "noneOf", value: ["v1"] }])).toMatch(/filter\[0\]/);
    expect(validateFilter([{ attribute: "agent.version", op: "eq", value: ["v1"] }])).toMatch(/filter\[0\]/);
  });

  it("refuses a clause that names both a column and an attribute", () => {
    expect(validateFilter([{ attribute: "agent.version", column: "model", op: "eq", value: "v2" }])).toMatch(/filter\[0\]/);
  });

  it("refuses more span attribute clauses than a monitor filter may hold", () => {
    const eleven = Array.from({ length: 11 }, (_, i) => ({ attribute: `k${i}`, op: "eq", value: "x" }));
    expect(validateFilter(eleven)).toMatch(/10/);
    expect(validateFilter(eleven.slice(0, 10))).toBeNull();
  });

  it("splits a stored filter into its column clauses and its span attribute clauses", () => {
    const column = { column: "name", op: "eq", value: "chat" };
    expect(splitFilter([column, v2, roles])).toEqual({ columns: [column], attributes: [v2, roles] });
    expect(splitFilter([])).toEqual({ columns: [], attributes: [] });
  });

  it("the evaluator body schema types each clause, so the API document describes a span attribute clause", () => {
    const body = (filter: unknown[]) => ({ name: "e", kind: "rule", config: { predicate: "" }, filter });
    expect(evaluatorSchema.parse(body([v2])).filter).toEqual([v2]);
    expect(evaluatorSchema.safeParse(body([{ attribute: "agent version", op: "eq", value: "v2" }])).success).toBe(false);
  });
});

import { describe, expect, it } from "vitest";

import { buildFullApp } from "./__fixtures__/full-app.js";
import { buildOpenApiDocument, isDocumentedRoute } from "./openapi.js";
import { contractOf } from "./route-contract.js";

/**
 * #120 — the OpenAPI document is derived from the contract each route declares where it is
 * registered (`contract({ body, query })`), never from a hand-kept table. A route that is mounted
 * without a contract, a write route that does not say what its body is, or a document that drops
 * a declared body or query parameter fails here.
 */
type Operation = {
  requestBody?: { content: Record<string, { schema: { $ref?: string } }> };
  parameters?: Array<{ name: string; in: string }>;
};

const WRITE_METHODS = new Set(["POST", "PUT", "PATCH", "DELETE"]);

function publicRoutes(app: ReturnType<typeof buildFullApp>): Map<string, ReturnType<typeof contractOf>> {
  const out = new Map<string, ReturnType<typeof contractOf>>();
  for (const r of app.routes) {
    if (r.method === "ALL" || r.method === "HEAD" || !isDocumentedRoute(r.path)) continue;
    const key = `${r.method} ${r.path}`;
    const found = contractOf(r.handler);
    if (found !== undefined) out.set(key, found);
    else if (!out.has(key)) out.set(key, undefined);
  }
  return out;
}

function toOpenApi(path: string): string {
  return path.replace(/:([A-Za-z0-9_]+)/g, "{$1}");
}

describe("OpenAPI coverage of every mounted route (#120)", () => {
  const app = buildFullApp();
  const routes = publicRoutes(app);
  const doc = buildOpenApiDocument(app.routes, "coverage") as { paths: Record<string, Record<string, Operation>> };

  it("mounts every public route with a contract", () => {
    const missing = [...routes].filter(([, spec]) => spec === undefined).map(([key]) => key);
    expect(missing).toEqual([]);
  });

  it("has every write route say what its body is", () => {
    const silent = [...routes]
      .filter(([key, spec]) => WRITE_METHODS.has(key.split(" ")[0]!) && spec?.body === undefined)
      .map(([key]) => key);
    expect(silent).toEqual([]);
  });

  it("documents the body and the query parameters each contract declares", () => {
    const gaps: string[] = [];
    for (const [key, spec] of routes) {
      if (spec === undefined) continue;
      const [method, path] = key.split(" ") as [string, string];
      const op = doc.paths[toOpenApi(path)]?.[method.toLowerCase()];
      if (op === undefined) {
        gaps.push(`${key}: not in the document`);
        continue;
      }
      if (spec.body !== undefined && spec.body.kind !== "none" && op.requestBody === undefined) {
        gaps.push(`${key}: no requestBody`);
      }
      if (spec.body?.kind === "none" && op.requestBody !== undefined) gaps.push(`${key}: a requestBody it does not read`);
      const documented = new Set((op.parameters ?? []).filter((p) => p.in === "query").map((p) => p.name));
      for (const name of Object.keys(spec.query?.shape ?? {})) {
        if (!documented.has(name)) gaps.push(`${key}: query parameter ${name} missing`);
      }
    }
    expect(gaps).toEqual([]);
  });

  it("documents the key of the annotation delete in the query, with no body", () => {
    const op = doc.paths["/v1/traces/{traceId}/annotations"]!["delete"]!;
    const query = (op.parameters ?? []).filter((p) => p.in === "query");
    expect(query.map((p) => p.name).sort()).toEqual(["annotatorKind", "name", "spanId"]);
    expect(query.filter((p) => (p as { required?: boolean }).required).map((p) => p.name).sort()).toEqual([
      "annotatorKind",
      "name",
    ]);
    expect(op.requestBody).toBeUndefined();
  });
});

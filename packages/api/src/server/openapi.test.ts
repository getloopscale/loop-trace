import { describe, expect, test } from "vitest";

import { buildOpenApiDocument, type MountedRoute } from "./openapi.js";
import { buildFullApp } from "./__fixtures__/full-app.js";

/**
 * M126 — the OpenAPI document's `paths` byte-order MUST be deterministic (sorted), NOT a function of
 * route-registration order. Before this fix the generated snapshot byte-order tracked `app.routes`
 * insertion order, and the drift test compared content (order-blind) so a pure reorder silently forced a
 * regenerate-or-drift trap (issue #59). These tests pin the sort so a reorder can never change the emitted
 * bytes.
 */

// Two route sets with the SAME routes in DIFFERENT registration order + mixed methods on one path.
const routesA: MountedRoute[] = [
  { method: "GET", path: "/v1/traces" },
  { method: "POST", path: "/v1/runs" },
  { method: "GET", path: "/v1/datasets" },
  { method: "POST", path: "/v1/datasets" },
  { method: "GET", path: "/v1/traces/:id" },
];
const routesB: MountedRoute[] = [
  { method: "POST", path: "/v1/datasets" },
  { method: "GET", path: "/v1/traces/:id" },
  { method: "POST", path: "/v1/runs" },
  { method: "GET", path: "/v1/datasets" },
  { method: "GET", path: "/v1/traces" },
];

function pathsOf(doc: Record<string, unknown>): Record<string, Record<string, unknown>> {
  return doc["paths"] as Record<string, Record<string, unknown>>;
}

describe("buildOpenApiDocument — deterministic path ordering (M126, #59)", () => {
  test("paths keys are emitted in sorted order regardless of route-registration order", () => {
    // Distinct version keys dodge the internal (routes-signature, version) memo cache.
    const paths = pathsOf(buildOpenApiDocument(routesA, "m126-a"));
    const keys = Object.keys(paths);
    expect(keys).toEqual([...keys].sort());
  });

  test("per-path method maps are emitted in sorted order", () => {
    const paths = pathsOf(buildOpenApiDocument(routesA, "m126-methods"));
    const methods = Object.keys(paths["/v1/datasets"]); // has get + post
    expect(methods).toEqual([...methods].sort());
    expect(methods).toEqual(["get", "post"]);
  });

  test("reordering the routes produces byte-identical paths (order-independence)", () => {
    const a = JSON.stringify(pathsOf(buildOpenApiDocument(routesA, "m126-stable-a")));
    const b = JSON.stringify(pathsOf(buildOpenApiDocument(routesB, "m126-stable-b")));
    expect(a).toBe(b);
  });
});

describe("buildOpenApiDocument — synthetic-case jobs (#78)", () => {
  // The mounted routes, contracts included: the request body comes from the route's contract (#120).
  const routes: MountedRoute[] = buildFullApp().routes.filter((r) => r.path.includes("/synthetic-jobs"));

  test("the start route answers 202 with the job and documents its body", () => {
    const paths = pathsOf(buildOpenApiDocument(routes, "synthetic-jobs"));
    const post = paths["/v1/datasets/{datasetId}/synthetic-jobs"]!["post"] as {
      responses: Record<string, { content: { "application/json": { schema: { $ref: string } } } }>;
      requestBody: { content: { "application/json": { schema: { $ref: string } } } };
    };
    expect(Object.keys(post.responses)).toContain("202");
    expect(Object.keys(post.responses)).not.toContain("200");
    expect(post.responses["202"]!.content["application/json"].schema.$ref).toBe("#/components/schemas/SyntheticCaseJob");
    expect(post.requestBody.content["application/json"].schema.$ref).toBe("#/components/schemas/SyntheticCasesRequestBody");
  });

  test("the read route answers 200 with the job", () => {
    const paths = pathsOf(buildOpenApiDocument(routes, "synthetic-jobs-read"));
    const get = paths["/v1/datasets/{datasetId}/synthetic-jobs/{jobId}"]!["get"] as {
      responses: Record<string, { content: { "application/json": { schema: { $ref: string } } } }>;
    };
    expect(get.responses["200"]!.content["application/json"].schema.$ref).toBe("#/components/schemas/SyntheticCaseJob");
  });
});

describe("buildOpenApiDocument — monitor filter (#115)", () => {
  // The mounted route, contract included: the request body comes from the route's contract (#120).
  const routes: MountedRoute[] = buildFullApp().routes.filter((r) => r.path === "/v1/monitors");

  test("the create route documents its body, and both the body and the record carry the filter", () => {
    const doc = buildOpenApiDocument(routes, "monitor-filter") as {
      paths: Record<string, Record<string, { requestBody: { content: { "application/json": { schema: { $ref: string } } } } }>>;
      components: { schemas: Record<string, { properties: Record<string, unknown>; required?: string[] }> };
    };
    const post = doc.paths["/v1/monitors"]!["post"]!;
    expect(post.requestBody.content["application/json"].schema.$ref).toBe("#/components/schemas/MonitorCreateBody");

    const filter = doc.components.schemas["MonitorCreateBody"]!.properties["filter"] as {
      type: string;
      items: { oneOf: { properties: { op: { enum: string[] }; attribute: { pattern: string } } }[] };
    };
    expect(filter.type).toBe("array");
    expect(filter.items.oneOf.map((c) => c.properties.op.enum)).toEqual([["eq"], ["anyOf"]]);
    expect(filter.items.oneOf[0]!.properties.attribute.pattern).toBe("^[A-Za-z0-9_.:-]{1,128}$");

    const record = doc.components.schemas["MonitorRecord"]!;
    expect(record.properties).toHaveProperty("filter");
    expect(record.required).toContain("filter");
  });
});

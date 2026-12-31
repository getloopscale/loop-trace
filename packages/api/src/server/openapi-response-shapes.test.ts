import { Hono } from "hono";
import { describe, expect, it } from "vitest";
import { z } from "zod";

import { buildOpenApiDocument } from "./openapi.js";
import { wiredApp } from "../test-support/wired-app.js";
import { recordResponses, undocumentedResponses, type RecordedResponse } from "../test-support/response-writes.js";

/**
 * #125: the served `/openapi.json` describes what every route answers on success, so a client generated from
 * it gets a typed answer. Each operation's 2xx answer names a component for each media type, or is a 204 with
 * no body. What the handlers really answer is held to the same document by the guard every suite runs with
 * (`response-shape-guard.setup.ts`); the second block checks that guard.
 */

type Response2xx = { content?: Record<string, { schema?: { $ref?: string } }> };
type Operation = { responses: Record<string, Response2xx> };

/** The operations whose first 2xx answer is not typed, as `METHOD /path`. */
function untypedOperations(document: Record<string, unknown>): string[] {
  const paths = document["paths"] as Record<string, Record<string, Operation>>;
  const untyped: string[] = [];
  for (const [path, methods] of Object.entries(paths)) {
    for (const [method, operation] of Object.entries(methods)) {
      const status = Object.keys(operation.responses).find((s) => s.startsWith("2"));
      const answer = status === undefined ? undefined : operation.responses[status];
      const typed =
        answer !== undefined &&
        (answer.content === undefined
          ? status === "204"
          : Object.values(answer.content).every((media) => media.schema?.$ref !== undefined));
      if (!typed) untyped.push(`${method.toUpperCase()} ${path}`);
    }
  }
  return untyped.sort();
}

describe("the served document types every success answer (#125)", () => {
  it("names a component for each 2xx answer, or documents a 204 with no body", async () => {
    const document = (await (await wiredApp(null).request("/openapi.json")).json()) as Record<string, unknown>;

    expect(Object.keys(document["paths"] as object).length).toBeGreaterThan(0);
    expect(untypedOperations(document)).toEqual([]);
  });

  it("documents the CSV page GET /v1/traces answers with format=csv", async () => {
    const document = (await (await wiredApp(null).request("/openapi.json")).json()) as Record<string, unknown>;
    const list = (document["paths"] as Record<string, Record<string, Operation>>)["/v1/traces"]!["get"]!;

    expect(Object.keys(list.responses["200"]!.content ?? {}).sort()).toEqual(["application/json", "text/csv"]);
  });

  it("leaves the web bundle out: its files are not API operations", () => {
    const document = buildOpenApiDocument([
      { method: "GET", path: "/v1/traces" },
      { method: "GET", path: "/assets/*" },
      { method: "GET", path: "/*" },
    ]);

    expect(Object.keys(document["paths"] as object)).toEqual(["/v1/traces"]);
  });
});

/** The answers `app` gives to `requests` (`METHOD /path`), recorded the way the guard records them. */
async function answersOf(app: Hono, requests: string[]): Promise<RecordedResponse[]> {
  const recorded: RecordedResponse[] = [];
  const stop = await recordResponses(recorded);
  try {
    for (const request of requests) {
      const [method, path] = request.split(" ") as [string, string];
      await app.request(path, { method });
    }
  } finally {
    stop();
  }
  return recorded;
}

describe("the response guard (#125)", () => {
  const thing = z.object({ id: z.string() });
  const json = (component: string) => ({ content: { "application/json": { schema: { $ref: `#/components/schemas/${component}` } } } });
  const document = {
    paths: {
      "/things/{id}": { get: { responses: { "200": json("Thing") } } },
      "/things": { delete: { responses: { "204": {} } } },
    },
  };
  const components = { Thing: thing };

  it("passes an answer the document describes", async () => {
    const app = new Hono();
    app.use("*", async (_c, next) => next());
    app.get("/things/:id", (c) => c.json({ id: c.req.param("id") }));

    expect(await undocumentedResponses(await answersOf(app, ["GET /things/1"]), document, components)).toEqual([]);
  });

  it("names a body the component's schema refuses, a status not listed and a media type not listed", async () => {
    const app = new Hono();
    app.use("*", async (_c, next) => next());
    app.get("/things/:id", (c) => {
      const id = c.req.param("id");
      if (id === "created") return c.json({ id }, 201);
      if (id === "csv") return c.body("id\n1", 200, { "content-type": "text/csv" });
      return c.json({ name: id });
    });

    expect(await undocumentedResponses(await answersOf(app, ["GET /things/1", "GET /things/created", "GET /things/csv"]), document, components)).toEqual([
      "GET /things/{id} answers 201 and documents 200",
      "GET /things/{id} answers a body Thing refuses: id Required",
      "GET /things/{id} answers text/csv and documents application/json",
    ]);
  });

  it("passes a documented 204 and leaves error answers alone", async () => {
    const app = new Hono();
    app.use("*", async (_c, next) => next());
    app.delete("/things", (c) => c.body(null, 204));
    app.get("/things/:id", (c) => c.json({ code: "NOT_FOUND" }, 404));

    expect(await undocumentedResponses(await answersOf(app, ["GET /things/1", "DELETE /things"]), document, components)).toEqual([]);
  });
});

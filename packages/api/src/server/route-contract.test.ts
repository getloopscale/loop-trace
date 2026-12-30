import { Hono } from "hono";
import { describe, expect, it } from "vitest";
import { z } from "zod";

import { contract, contractOf, UndeclaredRequestReadError } from "./route-contract.js";

/**
 * #120 — a contract is what a route reads. Reading a query parameter or a body the contract does
 * not declare, or accepting a body its schema refuses, is an error the tests of that route meet.
 */
function appWith(spec: Parameters<typeof contract>[0], handler: Parameters<Hono["post"]>[1]) {
  const app = new Hono();
  const errors: unknown[] = [];
  app.onError((err, c) => {
    errors.push(err);
    return c.json({ code: "INTERNAL" }, 500);
  });
  app.post("/r", contract(spec), handler);
  return { app, errors };
}

describe("route contract (#120)", () => {
  it("lets a handler read the query parameters it declares", async () => {
    const { app, errors } = appWith({ body: { kind: "none" }, query: z.object({ name: z.string() }) }, (c) =>
      c.json({ name: c.req.query("name") }),
    );
    const res = await app.request("/r?name=a", { method: "POST" });
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ name: "a" });
    expect(errors).toEqual([]);
  });

  it("fails a handler that reads a query parameter it does not declare", async () => {
    const { app, errors } = appWith({ body: { kind: "none" }, query: z.object({ name: z.string() }) }, (c) =>
      c.json({ kind: c.req.query("kind") }),
    );
    expect((await app.request("/r?kind=x", { method: "POST" })).status).toBe(500);
    expect(errors[0]).toBeInstanceOf(UndeclaredRequestReadError);
    expect(String(errors[0])).toContain("kind");
  });

  it("fails a handler that reads a body its contract says it does not take", async () => {
    const { app, errors } = appWith({ body: { kind: "none" } }, async (c) => c.json(await c.req.json()));
    const res = await app.request("/r", { method: "POST", body: "{}", headers: { "content-type": "application/json" } });
    expect(res.status).toBe(500);
    expect(errors[0]).toBeInstanceOf(UndeclaredRequestReadError);
  });

  it("fails a handler that accepts a body its declared schema refuses", async () => {
    const schema = z.object({ name: z.string() });
    const { app, errors } = appWith({ body: { kind: "json", name: "Thing", schema } }, async (c) => {
      await c.req.json();
      return c.json({ ok: true });
    });
    const res = await app.request("/r", { method: "POST", body: JSON.stringify({ name: 7 }), headers: { "content-type": "application/json" } });
    expect(res.status).toBe(500);
    expect(errors[0]).toBeInstanceOf(UndeclaredRequestReadError);
  });

  it("leaves a refusal of the handler alone", async () => {
    const schema = z.object({ name: z.string() });
    const { app, errors } = appWith({ body: { kind: "json", name: "Thing", schema } }, async (c) => {
      await c.req.json();
      return c.json({ code: "INVALID_BODY" }, 400);
    });
    const res = await app.request("/r", { method: "POST", body: JSON.stringify({ name: 7 }), headers: { "content-type": "application/json" } });
    expect(res.status).toBe(400);
    expect(errors).toEqual([]);
  });

  it("is found on the route it was mounted on", () => {
    const spec = { body: { kind: "none" as const } };
    const app = new Hono();
    app.post("/r", contract(spec), (c) => c.json({}));
    expect(app.routes.map((r) => contractOf(r.handler)).filter(Boolean)).toEqual([spec]);
  });
});

import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import type pg from "pg";
import type { Hono } from "hono";
import { createPool } from "@looptrace/core/infra";

import { bootstrap } from "./index.js";

/**
 * An evaluator filter clause on a span attribute (#123), through the server as `bootstrap` wires it:
 * the write-time check, the automatic evaluation the ingest queues, and an on-demand run. LoopFactory
 * runs one native evaluator per judge and needs it to judge only the passes of one configuration.
 * Gated by LOOPTRACE_PG_URI.
 */
const PG_URI = process.env["LOOPTRACE_PG_URI"];
const suite = PG_URI ? describe : describe.skip;

const V2 = { attribute: "agent.version", op: "eq", value: "v2" };

interface SpanInput {
  traceId: string;
  spanId: string;
  name?: string;
  parentSpanId?: string;
  attributes?: Record<string, string>;
}

function otlp(spans: SpanInput[]): string {
  return JSON.stringify({
    resourceSpans: [
      {
        scopeSpans: [
          {
            spans: spans.map((s) => ({
              traceId: s.traceId,
              spanId: s.spanId,
              ...(s.parentSpanId !== undefined ? { parentSpanId: s.parentSpanId } : {}),
              name: s.name ?? "chat",
              startTimeUnixNano: "1700000000000000000",
              endTimeUnixNano: "1700000000100000000",
              attributes: Object.entries(s.attributes ?? {}).map(([key, value]) => ({ key, value: { stringValue: value } })),
            })),
          },
        ],
      },
    ],
  });
}

suite("evaluator filter on a span attribute (integration, #123)", () => {
  let app: Hono;
  let served: pg.Pool;
  // The server's pool refuses a statement made outside a workspace; the test reads through its own.
  let pool: pg.Pool;
  let stop: () => void;
  let drain: () => Promise<void>;

  beforeAll(async () => {
    ({ app, pool: served, stop, drain } = await bootstrap(PG_URI as string));
    pool = createPool(PG_URI as string);
  });

  beforeEach(async () => {
    await pool.query("TRUNCATE spans, traces, sessions, eval_jobs, evaluators, monitors, span_evaluations");
  });

  afterAll(async () => {
    stop();
    await drain();
    await served.end();
    await pool.end();
  });

  const call = (method: string, path: string, body?: unknown) =>
    app.request(`http://x${path}`, {
      method,
      ...(body !== undefined ? { headers: { "content-type": "application/json" }, body: JSON.stringify(body) } : {}),
    });

  async function ingest(spans: SpanInput[]): Promise<void> {
    const res = await app.request("http://x/v1/traces", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: otlp(spans),
    });
    expect(res.status, await res.clone().text()).toBe(200);
    // The ingest answers before its automatic evaluation is queued (ADR D5).
    await drain();
  }

  async function createEvaluator(over: Record<string, unknown>): Promise<string> {
    const res = await call("POST", "/v1/evaluators", {
      name: "per_version",
      kind: "rule",
      config: { predicate: "" },
      ...over,
    });
    expect(res.status, await res.clone().text()).toBe(200);
    return ((await res.json()) as { id: string }).id;
  }

  async function queuedTraces(): Promise<string[]> {
    const { rows } = await pool.query<{ trace_id: string }>("SELECT trace_id FROM eval_jobs ORDER BY trace_id");
    return rows.map((r) => r.trace_id);
  }

  async function judgedTraces(): Promise<string[]> {
    const { rows } = await pool.query<{ trace_id: string }>(
      "SELECT DISTINCT trace_id FROM span_evaluations WHERE name = 'per_version' ORDER BY trace_id",
    );
    return rows.map((r) => r.trace_id);
  }

  async function run(id: string, body: unknown): Promise<{ status: string; scored: number }> {
    const res = await call("POST", `/v1/evaluators/${id}/run`, body);
    expect(res.status, await res.clone().text()).toBe(202);
    const job = (await res.json()) as { id: string };
    for (let i = 0; i < 200; i += 1) {
      const polled = (await (await call("GET", `/v1/evaluator-run-jobs/${job.id}`)).json()) as {
        status: string;
        scored: number;
        error?: string;
      };
      if (polled.status === "completed") return polled;
      if (polled.status === "failed") throw new Error(`run failed: ${JSON.stringify(polled)}`);
      await new Promise((r) => setTimeout(r, 10));
    }
    throw new Error("the run never ended");
  }

  it("stores a span attribute clause and reads it back", async () => {
    const id = await createEvaluator({ filter: [V2, { attribute: "factory.role", op: "anyOf", value: ["builder"] }] });
    const read = (await (await call("GET", `/v1/evaluators/${id}`)).json()) as { filter: unknown[] };
    expect(read.filter).toEqual([V2, { attribute: "factory.role", op: "anyOf", value: ["builder"] }]);
  });

  it("answers 400 INVALID_FILTER for an attribute key outside the allowed characters and stores nothing", async () => {
    const res = await call("POST", "/v1/evaluators", {
      name: "per_version",
      kind: "rule",
      config: { predicate: "" },
      filter: [{ attribute: "agent version", op: "eq", value: "v2" }],
    });
    expect(res.status).toBe(400);
    expect(((await res.json()) as { code: string }).code).toBe("INVALID_FILTER");
    const list = (await (await call("GET", "/v1/evaluators")).json()) as { evaluators: unknown[] };
    expect(list.evaluators).toEqual([]);
  });

  it("answers 400 INVALID_FILTER when an edit sends an invalid attribute clause, and keeps the stored filter", async () => {
    const id = await createEvaluator({ filter: [V2] });
    const res = await call("PUT", `/v1/evaluators/${id}`, { filter: [{ attribute: "agent.version", op: "noneOf", value: ["v1"] }] });
    expect(res.status).toBe(400);
    expect(((await res.json()) as { code: string }).code).toBe("INVALID_FILTER");
    const read = (await (await call("GET", `/v1/evaluators/${id}`)).json()) as { filter: unknown[] };
    expect(read.filter).toEqual([V2]);
  });

  it("queues automatic evaluation only for the traces of the batch whose spans carry the attribute", async () => {
    await createEvaluator({ autoEnabled: true, filter: [V2] });
    await ingest([
      { traceId: "trace-v1", spanId: "span-v1", attributes: { "agent.version": "v1" } },
      { traceId: "trace-v2", spanId: "span-v2", attributes: { "agent.version": "v2" } },
      { traceId: "trace-none", spanId: "span-none" },
    ]);
    expect(await queuedTraces()).toEqual(["trace-v2"]);
  });

  it("queues a trace whose attribute arrived on a span of an earlier batch", async () => {
    // The verdict-bearing span a customer sends later carries none of the agent's attributes.
    await ingest([{ traceId: "trace-late", spanId: "span-root", attributes: { "agent.version": "v2" } }]);
    await createEvaluator({ autoEnabled: true, filter: [V2] });
    await ingest([{ traceId: "trace-late", spanId: "span-child", parentSpanId: "span-root", name: "tool" }]);
    expect(await queuedTraces()).toEqual(["trace-late"]);
  });

  it("an on-demand run over the newest traces judges only those whose spans carry the attribute", async () => {
    await ingest([
      { traceId: "trace-v1", spanId: "span-v1", attributes: { "agent.version": "v1" } },
      { traceId: "trace-v2", spanId: "span-v2", attributes: { "agent.version": "v2" } },
    ]);
    const id = await createEvaluator({ filter: [V2] });
    const done = await run(id, {});
    expect(done.scored).toBe(1);
    expect(await judgedTraces()).toEqual(["trace-v2"]);
  });

  it("an on-demand run over named traces skips the ones the filter does not select", async () => {
    await ingest([
      { traceId: "trace-v1", spanId: "span-v1", attributes: { "agent.version": "v1" } },
      { traceId: "trace-v2", spanId: "span-v2", attributes: { "agent.version": "v2" } },
    ]);
    const id = await createEvaluator({ filter: [V2] });
    await run(id, { traceIds: ["trace-v1", "trace-v2"] });
    expect(await judgedTraces()).toEqual(["trace-v2"]);
  });

  it("an on-demand run holds a column clause and an attribute clause together", async () => {
    await ingest([
      { traceId: "trace-a", spanId: "span-a", name: "chat", attributes: { "agent.version": "v2" } },
      { traceId: "trace-b", spanId: "span-b", name: "plan", attributes: { "agent.version": "v2" } },
      { traceId: "trace-c", spanId: "span-c", name: "chat", attributes: { "agent.version": "v1" } },
    ]);
    const id = await createEvaluator({ filter: [{ column: "name", op: "eq", value: "chat" }, V2] });
    await run(id, {});
    expect(await judgedTraces()).toEqual(["trace-a"]);
  });
});

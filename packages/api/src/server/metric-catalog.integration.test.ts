/**
 * The built-in metric catalog (#77), through the HTTP surface a customer uses: spans arrive over
 * OTLP, the reference is a dataset item's `expected`, the evaluator names a metric instead of a
 * prompt, and the verdict is read from `span_evaluations`.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import {
  EvaluatorRunJobRegistry,
  metricDefinition,
  promptHash,
  type AuthVerifier,
  type EngineDeps,
  type JudgeClient,
  type Principal,
} from "@looptrace/core";
import { createSpanRepository, evaluatorRepoFromPool, migrateLatest } from "@looptrace/core/infra";
import type pg from "pg";

import { createApp } from "./app.js";

const PG_URI = process.env["LOOPTRACE_PG_URI"];
const suite = PG_URI ? describe : describe.skip;

const ALL = ["observability:read", "observability:write", "observability:delete"];
const principal = (scopes: string[], workspaceId: string): Principal => ({ workspaceId, userId: "u", role: "member", scopes });
const verifier: AuthVerifier = (() => {
  const map: Record<string, Principal> = {
    ro: principal(["observability:read"], "ws-metric"),
    none: principal([], "ws-metric"),
    rw: principal(ALL, "ws-metric"),
    other: principal(ALL, "ws-metric-other"),
  };
  return { resolvePrincipal: async (t) => map[t] ?? null, verify: async (t) => map[t] !== undefined };
})();

const START_NS = BigInt(Date.parse("2026-12-20T00:00:00.000Z")) * 1_000_000n;

/** A root agent span that called the tools a, b and c, one execute_tool span each. */
function otlpAgentTrace(traceId: string): string {
  const str = (key: string, value: string) => ({ key, value: { stringValue: value } });
  const tool = (name: string, i: number) => {
    const at = START_NS + BigInt(i + 1) * 1_000n;
    return {
      traceId,
      spanId: `tool-${name}-${traceId}`,
      parentSpanId: `root-${traceId}`,
      name: `execute_tool ${name}`,
      startTimeUnixNano: at.toString(),
      endTimeUnixNano: (at + 500n).toString(),
      status: { code: 1 },
      attributes: [str("gen_ai.operation.name", "execute_tool"), str("gen_ai.tool.name", name)],
    };
  };
  return JSON.stringify({
    resourceSpans: [
      {
        scopeSpans: [
          {
            spans: [
              {
                traceId,
                spanId: `root-${traceId}`,
                name: "agent",
                startTimeUnixNano: START_NS.toString(),
                endTimeUnixNano: (START_NS + 1_000_000n).toString(),
                status: { code: 1 },
                attributes: [str("input.value", "plan the trip"), str("output.value", "the trip is planned")],
              },
              ...["a", "b", "c"].map(tool),
            ],
          },
        ],
      },
    ],
  });
}

suite("built-in metric evaluators (integration)", () => {
  let pool: pg.Pool;
  let app: ReturnType<typeof createApp>;
  let judgedApp: ReturnType<typeof createApp>;

  beforeAll(async () => {
    const made = createSpanRepository(PG_URI as string);
    pool = made.pool;
    await migrateLatest(pool);
    const evaluatorRepo = evaluatorRepoFromPool(pool);
    // No judge of any kind: a deterministic metric must still score.
    const engine: EngineDeps = { evaluatorRepo, spanRepo: made.repo, judge: null, references: evaluatorRepo, backfillMax: 500 };
    app = createApp(made.repo, undefined, { verifier, requireCredential: true }, { repo: evaluatorRepo, engine, runJobs: new EvaluatorRunJobRegistry() });
    const judge: JudgeClient = { judge: async () => ({ score: 0.9, explanation: "relevant" }) };
    judgedApp = createApp(made.repo, undefined, { verifier, requireCredential: true }, {
      repo: evaluatorRepo,
      engine: { ...engine, judge },
      runJobs: new EvaluatorRunJobRegistry(),
    });
  });

  beforeEach(async () => {
    await pool.query("TRUNCATE spans, traces, sessions, evaluators, monitors, span_evaluations, datasets, dataset_items CASCADE");
  });

  afterAll(async () => {
    await pool.end();
  });

  const req = (method: string, path: string, token: string, body?: unknown, on = app) =>
    on.request(`http://x${path}`, {
      method,
      headers: {
        authorization: `Bearer ${token}`,
        ...(body !== undefined ? { "content-type": "application/json" } : {}),
      },
      ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
    });

  async function ingest(traceId: string, token: string): Promise<void> {
    const r = await app.request("http://x/v1/traces", {
      method: "POST",
      headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
      body: otlpAgentTrace(traceId),
    });
    expect(r.status).toBe(200);
  }

  async function datasetWith(traceId: string, expected: unknown, token: string): Promise<string> {
    const created = await req("POST", "/v1/datasets", token, { name: "reference-calls" });
    expect(created.status).toBe(200);
    const id = ((await created.json()) as { id: string }).id;
    const added = await req("POST", `/v1/datasets/${id}/items`, token, { traceId, expected });
    expect(added.status).toBe(200);
    return id;
  }

  async function createMetricEvaluator(token: string, config: Record<string, unknown>, on = app): Promise<{ id: string; config: unknown }> {
    const r = await req("POST", "/v1/evaluators", token, { name: "tool-f1", kind: "metric", config }, on);
    expect(r.status).toBe(200);
    return (await r.json()) as { id: string; config: unknown };
  }

  async function runToEnd(evaluatorId: string, traceIds: string[], token: string, on = app) {
    const run = await req("POST", `/v1/evaluators/${evaluatorId}/run`, token, { traceIds }, on);
    expect(run.status).toBe(202);
    const jobId = ((await run.json()) as { id: string }).id;
    for (let i = 0; i < 200; i += 1) {
      const body = (await (await req("GET", `/v1/evaluator-run-jobs/${jobId}`, token, undefined, on)).json()) as {
        status: string;
        scored: number;
        skipped: number;
        errors: number;
      };
      if (body.status === "completed" || body.status === "failed") return body;
      await new Promise((res) => setTimeout(res, 10));
    }
    throw new Error(`run job ${jobId} never ended`);
  }

  it("an evaluator created with metric tool_call_f1 scores an ingested trace with no judge configured", async () => {
    await ingest("tm1", "rw");
    await datasetWith("tm1", { toolCalls: ["a", "c", "d"] }, "rw");
    const ev = await createMetricEvaluator("rw", { metric: "tool_call_f1" });
    expect(ev.config).toEqual({ metric: "tool_call_f1", version: 1 });

    expect(await runToEnd(ev.id, ["tm1"], "rw")).toMatchObject({ status: "completed", scored: 1, skipped: 0, errors: 0 });

    const { rows } = await pool.query<{ span_id: string; score: number; label: string; prompt_hash: string | null }>(
      "SELECT span_id, score, label, prompt_hash FROM span_evaluations WHERE workspace_id = 'ws-metric' AND name = 'tool-f1'",
    );
    expect(rows).toHaveLength(1);
    expect(rows[0]!.span_id).toBe("root-tm1");
    expect(rows[0]!.score).toBeCloseTo(2 / 3, 12);
    expect(rows[0]!.label).toBe("pass");
    expect(rows[0]!.prompt_hash).toBeNull();
  });

  it("never reads another workspace's dataset item as the reference", async () => {
    await ingest("tm2", "rw");
    await datasetWith("tm2", { toolCalls: ["a", "b", "c"] }, "rw");
    await ingest("tm2", "other");
    const ev = await createMetricEvaluator("other", { metric: "tool_call_f1" });
    expect(await runToEnd(ev.id, ["tm2"], "other")).toMatchObject({ status: "completed", scored: 0, skipped: 1 });
    const { rows } = await pool.query("SELECT 1 FROM span_evaluations WHERE workspace_id = 'ws-metric-other'");
    expect(rows).toEqual([]);
  });

  it("records the hash of an LLM metric's prompt on its verdict", async () => {
    await ingest("tm3", "rw");
    const ev = await createMetricEvaluator("rw", { metric: "response_relevancy" }, judgedApp);
    expect(await runToEnd(ev.id, ["tm3"], "rw", judgedApp)).toMatchObject({ status: "completed", scored: 1 });
    const { rows } = await pool.query<{ score: number; prompt_hash: string }>(
      "SELECT score, prompt_hash FROM span_evaluations WHERE workspace_id = 'ws-metric' AND name = 'tool-f1'",
    );
    expect(rows).toEqual([{ score: 0.9, prompt_hash: promptHash(metricDefinition("response_relevancy")!.prompt!) }]);
  });

  it("lists the catalog to a reader, and to nobody without the read scope", async () => {
    const r = await req("GET", "/v1/metrics/catalog", "ro");
    expect(r.status).toBe(200);
    const body = (await r.json()) as { metrics: { name: string; version: number; method: string; inputs: { name: string }[] }[] };
    const f1 = body.metrics.find((m) => m.name === "tool_call_f1");
    expect(f1).toMatchObject({ version: 1, method: "deterministic" });
    expect(f1!.inputs.map((i) => i.name)).toEqual(["tool_calls", "reference_tool_calls"]);
    expect((await req("GET", "/v1/metrics/catalog", "none")).status).toBe(403);
    expect((await app.request("http://x/v1/metrics/catalog")).status).toBe(401);
  });
});

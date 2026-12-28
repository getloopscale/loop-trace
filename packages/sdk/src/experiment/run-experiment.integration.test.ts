import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { EvaluatorRunJobRegistry, RateLimiter, type EngineDeps } from "@looptrace/core";
import { createSpanRepository, evaluatorRepoFromPool, migrateLatest } from "@looptrace/core/infra";
import { createApp } from "@looptrace/api";
import type pg from "pg";

import { serveEngine, type EngineServer } from "../__fixtures__/engine-server.js";
import { LoopTraceReadClient } from "../read/client.js";
import { LoopTraceApiError } from "../read/errors.js";
import { initLoopTrace, type LoopTrace } from "../sdk.js";
import { EXPERIMENT_RUN_ATTRIBUTE, runExperiment, type ExperimentItem } from "./run-experiment.js";

// #79: an experiment run from code against the real engine (Postgres, HTTP over a socket, the OTLP
// exporter included), read back item by item and compared with a baseline.

const PG_URI = process.env["LOOPTRACE_PG_URI"];
const suite = PG_URI ? describe : describe.skip;

suite("runExperiment against the real engine (integration, #79)", () => {
  let pool: pg.Pool;
  let server: EngineServer;
  let client: LoopTraceReadClient;
  let tracing: LoopTrace;

  beforeAll(async () => {
    const made = createSpanRepository(PG_URI as string);
    pool = made.pool;
    await migrateLatest(pool);
    const evaluatorRepo = evaluatorRepoFromPool(pool);
    const engine: EngineDeps = { evaluatorRepo, spanRepo: made.repo, judge: null, backfillMax: 100 };
    const app = createApp(
      made.repo,
      undefined,
      {},
      { repo: evaluatorRepo, engine, runJobs: new EvaluatorRunJobRegistry() },
      undefined,
      undefined,
      { spanRepo: made.repo, evaluatorRepo, chat: null, judge: null, limiter: new RateLimiter(1000) },
    );
    server = await serveEngine(app);
    client = new LoopTraceReadClient({ baseUrl: server.url, apiKey: "looptrace_live_experiment" });
    tracing = initLoopTrace({ endpoint: server.url, serviceName: "experiment-test" });
  });

  beforeEach(async () => {
    await pool.query(
      "TRUNCATE dataset_items, datasets, experiment_runs, experiment_run_items, spans, traces, sessions, evaluators, span_evaluations",
    );
  });

  afterAll(async () => {
    await tracing.shutdown();
    await server.close();
    await pool.end();
  });

  async function threeItemDataset(name: string): Promise<{ id: string; version: number }> {
    const ds = await client.createDataset({ name });
    let version = ds.version;
    for (const [i, answer] of ["4", "6", "8"].entries()) {
      const detail = await client.addDatasetItem(ds.id, {
        input: `${i + 2} + ${i + 2}`,
        expected: answer,
        metadata: { index: i },
      });
      version = detail.version;
    }
    return { id: ds.id, version };
  }

  const exact = {
    name: "exact",
    score: ({ item, output }: { item: ExperimentItem; output: unknown }) => (output === String(item.expected) ? 1 : 0),
  };

  it("runs 3 items, stores 3 items and answers the paired comparison against the baseline variant", async () => {
    const ds = await threeItemDataset("arith");
    const add = (item: ExperimentItem) => {
      const [a, b] = (item.input ?? "").split(" + ").map(Number);
      return Promise.resolve({ output: String((a ?? 0) + (b ?? 0)), costUsd: 0.01, model: "calc-1" });
    };

    const baseline = await runExperiment(client, {
      dataset: { name: "arith", version: ds.version },
      variant: "baseline",
      task: add,
      metrics: [exact],
      tracing,
    });
    expect(baseline.run.status).toBe("completed");
    expect(baseline.comparison).toBeUndefined();

    const candidate = await runExperiment(client, {
      dataset: { name: "arith", version: ds.version },
      variant: "candidate",
      task: add,
      metrics: [exact],
      concurrency: 2,
      baseline: { variant: "baseline" },
      margins: { passRate: 0.05 },
      tracing,
    });

    const stored = await client.getExperimentRun(candidate.run.id);
    expect(stored.items).toHaveLength(3);
    for (const item of stored.items ?? []) {
      expect(item.passed).toBe(true);
      expect(item.score).toBe(1);
      expect(item.costUsd).toBe(0.01);
      expect(item.model).toBe("calc-1");
      expect(item.latencyMs).toBeGreaterThanOrEqual(0);
    }
    expect(stored.status).toBe("completed");
    expect(stored.datasetVersion).toBe(ds.version);

    const comparison = candidate.comparison;
    expect(comparison?.baselineRunId).toBe(baseline.run.id);
    expect(comparison?.candidateRunId).toBe(candidate.run.id);
    expect(comparison?.n).toBe(3);
    expect(comparison?.metrics.passRate.difference).toBe(0);
    expect(comparison?.metrics.passRate.margin).toBe(0.05);
    expect(comparison?.metrics.passRate.verdict).not.toBeNull();
  });

  it("stores an item whose task throws as failed, with the error message", async () => {
    await threeItemDataset("throws");
    const result = await runExperiment(client, {
      dataset: { name: "throws" },
      variant: "flaky",
      task: (item) => {
        if (item.metadata?.["index"] === 1) return Promise.reject(new Error("model refused the prompt"));
        return Promise.resolve(String(item.expected));
      },
      metrics: [exact],
    });

    const stored = await client.getExperimentRun(result.run.id);
    expect(stored.items).toHaveLength(3);
    const failed = (stored.items ?? []).filter((i) => i.error !== undefined);
    expect(failed).toHaveLength(1);
    expect(failed[0]?.error).toBe("model refused the prompt");
    expect(failed[0]?.passed).toBe(false);
    expect(stored.status).toBe("partial");
    expect(result.items.find((i) => i.error !== undefined)?.error).toBe("model refused the prompt");
  });

  it("links the task's spans to the run, so each item's trace is found from the experiment", async () => {
    await threeItemDataset("linked");
    const result = await runExperiment(client, {
      dataset: { name: "linked" },
      variant: "traced",
      task: async (item, ctx) => {
        // The task's own span: a child of the item span the runner opened.
        const span = tracing.tracer.startSpan("task.call", {}, ctx.context);
        span.end();
        return String(item.expected);
      },
      metrics: [exact],
      tracing,
    });

    const traceIds = result.items.map((i) => i.traceId);
    expect(traceIds.every((id) => typeof id === "string" && id.length === 32)).toBe(true);
    const listed = await client.listTraces({
      spanQuery: `attr:${EXPERIMENT_RUN_ATTRIBUTE}=${result.run.id}`,
      limit: 10,
    });
    expect(listed.traces.map((t) => t.traceId).sort()).toEqual([...traceIds].sort());
    const tree = await client.getTrace(traceIds[0] as string);
    expect(JSON.stringify(tree)).toContain("task.call");
  });

  it("scores each item with a named evaluator of the API", async () => {
    await threeItemDataset("judged");
    await client.createEvaluator({ name: "ok-span", kind: "rule", config: { predicate: "status:ok" } });
    const result = await runExperiment(client, {
      dataset: { name: "judged" },
      variant: "evaluated",
      task: (item) => Promise.resolve(String(item.expected)),
      evaluators: ["ok-span"],
      tracing,
    });
    for (const item of result.items) {
      expect(item.scores).toContainEqual(expect.objectContaining({ name: "ok-span", passed: true }));
    }
    const stored = await client.getExperimentRun(result.run.id);
    expect((stored.items ?? []).every((i) => i.passed === true)).toBe(true);
  });

  it("refuses a dataset version the dataset is no longer at, before running any task", async () => {
    const ds = await threeItemDataset("moved");
    let ran = 0;
    const attempt = runExperiment(client, {
      dataset: { name: "moved", version: ds.version - 1 },
      variant: "late",
      task: () => {
        ran += 1;
        return Promise.resolve("x");
      },
    });
    await expect(attempt).rejects.toBeInstanceOf(LoopTraceApiError);
    await expect(attempt).rejects.toMatchObject({ code: "DATASET_VERSION_CONFLICT" });
    expect(ran).toBe(0);
  });
});

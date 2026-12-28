import { describe, expect, it } from "vitest";

import type { DatasetDetail, ExperimentRun, ExternalItemResult } from "../read/types.js";
import { ExperimentError, runExperiment, type ExperimentClient } from "./run-experiment.js";

/** A fake of the client methods an experiment calls, typed by the client itself so drift fails tsc. */
function fakeClient(itemCount: number, runs: ExperimentRun[] = []) {
  const dataset: DatasetDetail = {
    id: "ds-1",
    name: "cases",
    createdAt: "2026-12-28T00:00:00.000Z",
    version: 7,
    items: Array.from({ length: itemCount }, (_, i) => ({
      traceId: `item-${i}`,
      inputSnapshot: `input ${i}`,
      split: "fixed",
      createdAt: "2026-12-28T00:00:00.000Z",
    })),
  };
  const run: ExperimentRun = {
    id: "run-new",
    datasetId: "ds-1",
    name: "candidate",
    mode: "external",
    variant: { name: "candidate" },
    datasetVersion: 7,
    status: "running",
    truncated: false,
    itemCount: 0,
    passCount: 0,
    totalCostUsd: 0,
    createdBy: "test",
    createdAt: "2026-12-28T00:00:00.000Z",
  };
  const posts: ExternalItemResult[][] = [];
  const calls: string[] = [];
  const client: ExperimentClient = {
    listDatasets: async () => ({ datasets: [{ ...dataset, itemCount }] }),
    getDataset: async () => dataset,
    listEvaluators: async () => ({ evaluators: [] }),
    runEvaluator: async () => {
      throw new Error("not used");
    },
    getTrace: async () => {
      throw new Error("not used");
    },
    getExperimentRun: async (id) => {
      const found = runs.find((r) => r.id === id);
      if (found === undefined) throw new Error(`no run ${id}`);
      return found;
    },
    listExperimentRuns: async () => ({ runs }),
    createExperimentRun: async () => {
      calls.push("create");
      return run;
    },
    postExperimentRunItems: async (_runId, body) => {
      posts.push(body.items);
      return { accepted: body.items.length, run };
    },
    finishExperimentRun: async () => ({ ...run, status: "completed" }),
    pairedComparison: async (options) => {
      calls.push(`compare ${options.baseline} ${options.candidate}`);
      return {} as Awaited<ReturnType<ExperimentClient["pairedComparison"]>>;
    },
  };
  return { client, posts, calls };
}

function finishedRun(id: string, variant: string, createdAt: string, extra: Partial<ExperimentRun> = {}): ExperimentRun {
  return {
    id,
    datasetId: "ds-1",
    name: variant,
    mode: "external",
    variant: { name: variant },
    datasetVersion: 7,
    status: "completed",
    truncated: false,
    itemCount: 3,
    passCount: 3,
    totalCostUsd: 0,
    createdBy: "test",
    createdAt,
    ...extra,
  };
}

describe("runExperiment", () => {
  it("never runs more tasks at once than the concurrency limit", async () => {
    const { client, posts } = fakeClient(6);
    let inFlight = 0;
    let peak = 0;
    await runExperiment(client, {
      dataset: { name: "cases" },
      variant: "candidate",
      concurrency: 2,
      task: async () => {
        inFlight += 1;
        peak = Math.max(peak, inFlight);
        await new Promise((r) => setTimeout(r, 5));
        inFlight -= 1;
        return "ok";
      },
    });
    expect(peak).toBe(2);
    expect(posts.flat()).toHaveLength(6);
  });

  it("stores an item whose metric throws as failed with the metric's error, and posts every item", async () => {
    const { client, posts } = fakeClient(3);
    const result = await runExperiment(client, {
      dataset: { name: "cases" },
      variant: "candidate",
      task: (item) => Promise.resolve(item.input ?? ""),
      metrics: [
        {
          name: "strict",
          score: ({ item }) => {
            if (item.traceId === "item-1") throw new Error("expected is missing");
            return 1;
          },
        },
      ],
    });
    const failed = posts.flat().filter((r) => r.error !== undefined);
    expect(failed).toEqual([
      expect.objectContaining({ datasetItemTraceId: "item-1", passed: false, error: "metric strict failed: expected is missing" }),
    ]);
    expect(posts.flat().filter((r) => r.passed)).toHaveLength(2);
    expect(result.items).toHaveLength(3);
  });

  it("passes an item only when every metric passes, and scores it with their mean", async () => {
    const { client, posts } = fakeClient(1);
    await runExperiment(client, {
      dataset: { name: "cases" },
      variant: "candidate",
      task: () => Promise.resolve({ output: { answer: 42 }, costUsd: 0.5, model: "m", promptTokens: 3 }),
      metrics: [
        { name: "high", score: () => 0.9 },
        { name: "low", score: () => ({ score: 0.3, passed: true }) },
        { name: "strict", score: () => 0.6, threshold: 0.8 },
      ],
    });
    expect(posts.flat()[0]).toMatchObject({
      passed: false,
      score: 0.6,
      output: '{"answer":42}',
      costUsd: 0.5,
      model: "m",
      promptTokens: 3,
    });
  });

  it("posts the results in batches of batchSize", async () => {
    const { client, posts } = fakeClient(5);
    await runExperiment(client, {
      dataset: { name: "cases" },
      variant: "candidate",
      batchSize: 2,
      task: () => Promise.resolve("x"),
    });
    expect(posts.map((p) => p.length)).toEqual([2, 2, 1]);
  });

  it("compares with the newest finished run of the baseline variant at the same dataset version", async () => {
    const { client, calls } = fakeClient(2, [
      finishedRun("old", "baseline", "2026-12-01T00:00:00.000Z"),
      finishedRun("newest", "baseline", "2026-12-20T00:00:00.000Z"),
      finishedRun("still-running", "baseline", "2026-12-27T00:00:00.000Z", { status: "running" }),
      finishedRun("other-version", "baseline", "2026-12-26T00:00:00.000Z", { datasetVersion: 6 }),
    ]);
    const result = await runExperiment(client, {
      dataset: { name: "cases" },
      variant: "candidate",
      baseline: { variant: "baseline" },
      task: () => Promise.resolve("x"),
    });
    expect(calls).toEqual(["create", "compare newest run-new"]);
    expect(result.comparison).toBeDefined();
  });

  it("refuses a baseline variant with no finished run before creating the run", async () => {
    const { client, calls } = fakeClient(2);
    await expect(
      runExperiment(client, {
        dataset: { name: "cases" },
        variant: "candidate",
        baseline: { variant: "nobody" },
        task: () => Promise.resolve("x"),
      }),
    ).rejects.toMatchObject({ code: "BASELINE_NOT_FOUND" });
    expect(calls).toEqual([]);
  });

  it("refuses bad options, an unknown dataset and evaluators without a flush, before creating a run", async () => {
    const { client, calls } = fakeClient(1);
    const task = () => Promise.resolve("x");
    await expect(runExperiment(client, { dataset: { name: "cases" }, variant: "c", concurrency: 0, task })).rejects.toBeInstanceOf(ExperimentError);
    await expect(runExperiment(client, { dataset: { name: "cases" }, variant: " ", task })).rejects.toMatchObject({ code: "INVALID_OPTIONS" });
    await expect(runExperiment(client, { dataset: { name: "cases" }, variant: "c", batchSize: 501, task })).rejects.toMatchObject({ code: "INVALID_OPTIONS" });
    await expect(runExperiment(client, { dataset: { name: "missing" }, variant: "c", task })).rejects.toMatchObject({ code: "DATASET_NOT_FOUND" });
    await expect(runExperiment(client, { dataset: { name: "cases" }, variant: "c", evaluators: ["judge"], task })).rejects.toMatchObject({ code: "INVALID_OPTIONS" });
    expect(calls).toEqual([]);
  });
});

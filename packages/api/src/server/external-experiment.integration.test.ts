import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { createSpanRepository, migrateLatest } from "@looptrace/core/infra";
import { RateLimiter } from "@looptrace/core";
import type pg from "pg";

import { createApp } from "./app.js";

// #72 and #73 through the HTTP surface on a real Postgres: datasets with versions and splits, external
// runs posted in batches, the held-out draw by seed, and the paired comparison of two runs.

const PG_URI = process.env["LOOPTRACE_PG_URI"];
const suite = PG_URI ? describe : describe.skip;

type Json = Record<string, unknown>;

interface ItemResult {
  datasetItemTraceId: string;
  passed: boolean;
  latencyMs: number;
  score?: number;
  costUsd?: number;
}

suite("external experiment runs and paired comparison (integration, #72 #73)", () => {
  let pool: pg.Pool;
  let app: ReturnType<typeof createApp>;

  beforeAll(async () => {
    const made = createSpanRepository(PG_URI as string);
    pool = made.pool;
    await migrateLatest(pool);
    app = createApp(made.repo, undefined, {}, undefined, undefined, undefined, {
      spanRepo: made.repo,
      evaluatorRepo: { listEvaluators: async () => [] } as never,
      // No provider: an external run must not need one.
      chat: null,
      judge: null,
      limiter: new RateLimiter(1000),
    });
  });

  beforeEach(async () => {
    await pool.query("TRUNCATE dataset_items, datasets, experiment_runs, experiment_run_items");
  });

  afterAll(async () => {
    await pool.end();
  });

  async function call(method: string, path: string, body?: unknown): Promise<{ status: number; json: Json }> {
    const res = await app.request(`http://x${path}`, {
      method,
      headers: { "content-type": "application/json" },
      ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
    });
    return { status: res.status, json: (await res.json()) as Json };
  }

  /** A dataset of `count` synthetic items, the first `heldOut` in the held_out split; returns their ids. */
  async function dataset(name: string, count: number, heldOut = 0): Promise<{ id: string; itemIds: string[] }> {
    const created = await call("POST", "/v1/datasets", { name });
    const id = created.json["id"] as string;
    for (let i = 0; i < count; i += 1) {
      const res = await call("POST", `/v1/datasets/${id}/items`, {
        input: `case ${i}`,
        expected: i % 2 === 0 ? "pass" : "fail",
        metadata: { index: i },
        ...(i < heldOut ? { split: "held_out" } : {}),
      });
      expect(res.status).toBe(200);
    }
    const detail = await call("GET", `/v1/datasets/${id}`);
    const items = detail.json["items"] as Array<{ traceId: string; metadata: { index: number } }>;
    const itemIds = [...items].sort((a, b) => a.metadata.index - b.metadata.index).map((i) => i.traceId);
    return { id, itemIds };
  }

  async function externalRun(datasetId: string, variant: string, extra: Json = {}): Promise<Json> {
    const res = await call("POST", "/v1/experiment-runs", { mode: "external", datasetId, variant: { name: variant }, ...extra });
    expect(res.status).toBe(200);
    return res.json;
  }

  async function postAll(runId: string, results: ItemResult[], batch = 50): Promise<void> {
    for (let i = 0; i < results.length; i += batch) {
      const res = await call("POST", `/v1/experiment-runs/${runId}/items`, { items: results.slice(i, i + batch) });
      expect(res.status).toBe(200);
    }
  }

  it("an item comes back with the split, expected and metadata it was created with, and bumps the version", async () => {
    const created = await call("POST", "/v1/datasets", { name: "fields" });
    expect(created.json["version"]).toBe(1);
    const id = created.json["id"] as string;
    const added = await call("POST", `/v1/datasets/${id}/items`, {
      input: "fix the flaky test",
      split: "held_out",
      expected: { verdict: "pass" },
      metadata: { issue: 1 },
    });
    expect(added.status).toBe(200);
    expect(added.json["version"]).toBe(2);
    const item = (added.json["items"] as Json[])[0]!;
    expect(item["split"]).toBe("held_out");
    expect(item["expected"]).toEqual({ verdict: "pass" });
    expect(item["metadata"]).toEqual({ issue: 1 });
  });

  it("refuses a split that is not a name, and metadata that is not an object", async () => {
    const id = (await call("POST", "/v1/datasets", { name: "bad-fields" })).json["id"] as string;
    expect((await call("POST", `/v1/datasets/${id}/items`, { input: "x", split: "Held Out" })).status).toBe(400);
    expect((await call("POST", `/v1/datasets/${id}/items`, { input: "x", metadata: [1, 2] })).status).toBe(400);
  });

  it("an external run takes 200 items in batches, idempotently, and finishes", async () => {
    const ds = await dataset("two-hundred", 200);
    const run = await externalRun(ds.id, "baseline");
    expect(run["status"]).toBe("running");
    expect(run["mode"]).toBe("external");
    expect(run["datasetVersion"]).toBe(201);
    const runId = run["id"] as string;
    const results = ds.itemIds.map((id, i): ItemResult => ({
      datasetItemTraceId: id,
      passed: i % 4 !== 0,
      latencyMs: 1000 + i,
      score: i % 4 === 0 ? 0 : 1,
      costUsd: 0.01,
    }));
    await postAll(runId, results);
    // The same batch delivered again changes nothing.
    await postAll(runId, results.slice(0, 50));
    const finished = await call("POST", `/v1/experiment-runs/${runId}/finish`);
    expect(finished.status).toBe(200);
    expect(finished.json["status"]).toBe("completed");
    expect(finished.json["itemCount"]).toBe(200);
    expect(finished.json["passCount"]).toBe(150);
    expect(finished.json["totalCostUsd"]).toBeCloseTo(2, 10);
    expect(typeof finished.json["finishedAt"]).toBe("string");
    // Finishing again answers the run as it is; posting after the finish is refused.
    expect((await call("POST", `/v1/experiment-runs/${runId}/finish`)).status).toBe(200);
    const late = await call("POST", `/v1/experiment-runs/${runId}/items`, { items: results.slice(0, 1) });
    expect(late.status).toBe(409);
    expect(late.json["code"]).toBe("RUN_FINISHED");
    const stored = await call("GET", `/v1/experiment-runs/${runId}`);
    expect((stored.json["items"] as unknown[]).length).toBe(200);
  });

  it("refuses an item that is not in the dataset, and stores nothing of that batch", async () => {
    const ds = await dataset("unknown-items", 3);
    const runId = (await externalRun(ds.id, "baseline"))["id"] as string;
    const res = await call("POST", `/v1/experiment-runs/${runId}/items`, {
      items: [
        { datasetItemTraceId: ds.itemIds[0], passed: true, latencyMs: 1 },
        { datasetItemTraceId: "not-an-item", passed: true, latencyMs: 1 },
      ],
    });
    expect(res.status).toBe(400);
    expect(res.json["code"]).toBe("UNKNOWN_ITEMS");
    const stored = await call("GET", `/v1/experiment-runs/${runId}`);
    expect(stored.json["itemCount"]).toBe(0);
  });

  it("an external run needs a variant name and takes no prompt override", async () => {
    const ds = await dataset("variant", 1);
    expect((await call("POST", "/v1/experiment-runs", { mode: "external", datasetId: ds.id })).status).toBe(400);
    expect(
      (await call("POST", "/v1/experiment-runs", {
        mode: "external",
        datasetId: ds.id,
        variant: { name: "v", promptOverride: "be brief" },
      })).status,
    ).toBe(400);
    expect((await call("POST", "/v1/experiment-runs", { mode: "batch", datasetId: ds.id })).status).toBe(400);
  });

  it("a provider run is still refused with 503 when no provider is configured", async () => {
    const ds = await dataset("provider", 1);
    const res = await call("POST", "/v1/experiment-runs", { datasetId: ds.id });
    expect(res.status).toBe(503);
    expect(res.json["code"]).toBe("RUN_DISABLED");
  });

  it("the same seed and version draw the same held-out items; another seed draws others", async () => {
    const ds = await dataset("held-out", 30, 20);
    const heldOutIds = new Set(ds.itemIds.slice(0, 20));
    const a = await externalRun(ds.id, "a", { heldOut: { count: 5, seed: "seed-1" } });
    const b = await externalRun(ds.id, "b", { heldOut: { count: 5, seed: "seed-1" } });
    const c = await externalRun(ds.id, "c", { heldOut: { count: 5, seed: "seed-2" } });
    const drawn = (run: Json) => (run["heldOut"] as { itemTraceIds: string[] }).itemTraceIds;
    expect(drawn(a)).toHaveLength(5);
    expect(drawn(b)).toEqual(drawn(a));
    expect(drawn(c)).not.toEqual(drawn(a));
    for (const id of drawn(a)) expect(heldOutIds.has(id)).toBe(true);
    expect(a["heldOut"]).toMatchObject({ seed: "seed-1", count: 5 });
    // An item outside the draw is not a result of this run.
    const outside = ds.itemIds.find((id) => !drawn(a).includes(id))!;
    const res = await call("POST", `/v1/experiment-runs/${a["id"] as string}/items`, {
      items: [{ datasetItemTraceId: outside, passed: true, latencyMs: 1 }],
    });
    expect(res.json["code"]).toBe("UNKNOWN_ITEMS");
    const tooMany = await call("POST", "/v1/experiment-runs", {
      mode: "external",
      datasetId: ds.id,
      variant: { name: "x" },
      heldOut: { count: 21, seed: "s" },
    });
    expect(tooMany.status).toBe(400);
    expect(tooMany.json["code"]).toBe("NOT_ENOUGH_HELD_OUT");
  });

  it("refuses a run for a dataset version that is not the current one", async () => {
    const ds = await dataset("stale", 2);
    const res = await call("POST", "/v1/experiment-runs", { mode: "external", datasetId: ds.id, variant: { name: "v" }, datasetVersion: 1 });
    expect(res.status).toBe(409);
    expect(res.json["code"]).toBe("DATASET_VERSION_CONFLICT");
  });

  it("pairs 40 results where the candidate fails 2 items the baseline passed", async () => {
    const ds = await dataset("paired", 40);
    const baselineId = (await externalRun(ds.id, "baseline"))["id"] as string;
    const candidateId = (await externalRun(ds.id, "candidate"))["id"] as string;
    // Baseline passes items 0..29 and fails 30..39; the candidate also fails items 0 and 1.
    await postAll(baselineId, ds.itemIds.map((id, i) => ({ datasetItemTraceId: id, passed: i < 30, latencyMs: 100 })));
    await postAll(candidateId, ds.itemIds.map((id, i) => ({ datasetItemTraceId: id, passed: i >= 2 && i < 30, latencyMs: 100 })));

    const early = await call("GET", `/v1/experiment-runs/paired-comparison?baseline=${baselineId}&candidate=${candidateId}`);
    expect(early.status).toBe(409);
    expect(early.json["code"]).toBe("RUN_NOT_FINISHED");

    await call("POST", `/v1/experiment-runs/${baselineId}/finish`);
    await call("POST", `/v1/experiment-runs/${candidateId}/finish`);
    const res = await call(
      "GET",
      `/v1/experiment-runs/paired-comparison?baseline=${baselineId}&candidate=${candidateId}&passRateMargin=0.1`,
    );
    expect(res.status).toBe(200);
    expect(res.json["n"]).toBe(40);
    expect(res.json["datasetVersion"]).toBe(41);
    expect(res.json["discordantPairs"]).toEqual({ total: 2, baselinePassedOnly: 2, candidatePassedOnly: 0 });
    expect(res.json["missingInBaseline"]).toEqual([]);
    expect(res.json["missingInCandidate"]).toEqual([]);
    const pass = (res.json["metrics"] as Record<string, Json>)["passRate"]!;
    // By hand (Agresti-Min): 2 pairs the baseline alone passed, 0 the other way; n* = 42;
    // d* = -2/42; se = sqrt((3/42 - (2/42)^2) / 42) = 0.0405794; ci = [-0.1271533, 0.0319152].
    // The reported difference is the plain one: -2/40 = -0.05.
    expect(pass["method"]).toBe("agresti_min_wald");
    expect(pass["baselineMean"]).toBeCloseTo(0.75, 10);
    expect(pass["candidateMean"]).toBeCloseTo(0.7, 10);
    expect(pass["difference"]).toBeCloseTo(-0.05, 10);
    expect(pass["standardError"]).toBeCloseTo(0.0405794, 6);
    expect((pass["ci95"] as Json)["lower"]).toBeCloseTo(-0.1271533, 6);
    expect((pass["ci95"] as Json)["upper"]).toBeCloseTo(0.0319152, 6);
    expect(pass["minimumDetectableEffect"]).toBeCloseTo(0.1136867, 6);
    expect(pass["margin"]).toBe(0.1);
    expect(pass["verdict"]).toBe("inconclusive");
    const latency = (res.json["metrics"] as Record<string, Json>)["latencyMs"]!;
    expect(latency["direction"]).toBe("lower_is_better");
    expect(latency["method"]).toBe("wald");
    expect(latency["difference"]).toBe(0);
    expect(latency["verdict"]).toBeNull();
  });

  it("refuses to pair runs over different versions of the dataset", async () => {
    const ds = await dataset("moved", 2);
    const a = (await externalRun(ds.id, "a"))["id"] as string;
    await call("POST", `/v1/datasets/${ds.id}/items`, { input: "one more" });
    const b = (await externalRun(ds.id, "b"))["id"] as string;
    await call("POST", `/v1/experiment-runs/${a}/finish`);
    await call("POST", `/v1/experiment-runs/${b}/finish`);
    // The older run still names the version it ran.
    expect((await call("GET", `/v1/experiment-runs/${a}`)).json["datasetVersion"]).toBe(3);
    const res = await call("GET", `/v1/experiment-runs/paired-comparison?baseline=${a}&candidate=${b}`);
    expect(res.status).toBe(409);
    expect(res.json["code"]).toBe("RUNS_NOT_PAIRABLE");
  });

  it("refuses a margin that is not a number >= 0", async () => {
    const res = await call("GET", "/v1/experiment-runs/paired-comparison?baseline=a&candidate=b&passRateMargin=-1");
    expect(res.status).toBe(400);
    expect(res.json["code"]).toBe("INVALID_QUERY");
  });

  it("does not post results to a provider run", async () => {
    const ds = await dataset("provider-run", 1);
    const runId = await pool.query<{ id: string }>(
      `INSERT INTO experiment_runs (workspace_id, dataset_id, name, variant, created_by)
       VALUES ('default', $1, 'p', '{}'::jsonb, 'u') RETURNING id`,
      [ds.id],
    );
    const res = await call("POST", `/v1/experiment-runs/${runId.rows[0]!.id}/items`, {
      items: [{ datasetItemTraceId: ds.itemIds[0], passed: true, latencyMs: 1 }],
    });
    expect(res.status).toBe(409);
    expect(res.json["code"]).toBe("RUN_NOT_EXTERNAL");
  });
});

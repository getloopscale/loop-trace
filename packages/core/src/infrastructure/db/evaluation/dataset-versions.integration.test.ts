import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { drizzle } from "drizzle-orm/node-postgres";
import { migrate } from "drizzle-orm/node-postgres/migrator";
import type pg from "pg";

import { createPool, DrizzleSpanRepository } from "../observability/drizzle-span-repository.js";

const PG_URI = process.env["LOOPTRACE_PG_URI"];
const MIGRATIONS = fileURLToPath(new URL("../migrations", import.meta.url));
const suite = PG_URI ? describe : describe.skip;

const WS = "ws-versions";

suite("dataset versions, splits and run versions (integration, #72)", () => {
  let pool: pg.Pool;
  let repo: DrizzleSpanRepository;

  beforeAll(async () => {
    pool = createPool(PG_URI as string);
    await migrate(drizzle(pool), { migrationsFolder: MIGRATIONS });
    repo = new DrizzleSpanRepository(drizzle(pool));
  });

  beforeEach(async () => {
    await pool.query(
      "TRUNCATE spans, traces, sessions, dataset_items, datasets, experiment_runs, experiment_run_items",
    );
  });

  afterAll(async () => {
    await pool.end();
  });

  async function onlyItem(datasetId: string) {
    const detail = await repo.getDataset(datasetId, WS);
    return { detail: detail!, item: detail!.items[0]! };
  }

  it("a new dataset is at version 1 and each added item makes a new version", async () => {
    const ds = await repo.createDataset("versions", WS);
    expect(ds.version).toBe(1);
    await repo.addSyntheticDatasetItem(ds.id, "in-1", "out-1", WS);
    await repo.addSyntheticDatasetItem(ds.id, "in-2", "out-2", WS);
    const detail = await repo.getDataset(ds.id, WS);
    expect(detail!.version).toBe(3);
    expect((await repo.listDatasets(WS))[0]!.version).toBe(3);
  });

  it("returns the split, expected and metadata an item was created with", async () => {
    const ds = await repo.createDataset("fields", WS);
    await repo.addSyntheticDatasetItem(ds.id, "in", "out", WS, {
      split: "held_out",
      expected: { label: "fixed", files: ["a.ts"] },
      metadata: { issue: 72, repo: "loopfactory" },
    });
    const { item } = await onlyItem(ds.id);
    expect(item.split).toBe("held_out");
    expect(item.expected).toEqual({ label: "fixed", files: ["a.ts"] });
    expect(item.metadata).toEqual({ issue: 72, repo: "loopfactory" });
  });

  // #91: a string expected value reads back as the same string, even when its text is valid JSON.
  it.each(["4", "not json", "true", "null", '{"label":"fixed"}', ""])(
    "a string expected value %j reads back as that string",
    async (expected) => {
      const ds = await repo.createDataset("string-expected", WS);
      await repo.addSyntheticDatasetItem(ds.id, "in", "out", WS, { expected });
      const { item } = await onlyItem(ds.id);
      expect(item.expected).toBe(expected);
    },
  );

  it("an item created without fields is in the fixed split with no expected or metadata", async () => {
    const ds = await repo.createDataset("defaults", WS);
    await repo.addSyntheticDatasetItem(ds.id, "in", "out", WS);
    const { item } = await onlyItem(ds.id);
    expect(item.split).toBe("fixed");
    expect(item).not.toHaveProperty("expected");
    expect(item).not.toHaveProperty("metadata");
  });

  it("re-adding a trace keeps the version; removing an item bumps it, removing an absent one does not", async () => {
    await repo.save([{
      spanId: "s1",
      traceId: "trace-1",
      name: "root",
      startTimeUnixNano: "1700000000000000000",
      endTimeUnixNano: "1700000000100000000",
      inputValue: "q",
      outputValue: "a",
    }], WS);
    const ds = await repo.createDataset("trace-items", WS);
    expect(await repo.addDatasetItem(ds.id, "trace-1", WS, { split: "regression" })).toBe(true);
    expect((await repo.getDataset(ds.id, WS))!.version).toBe(2);
    expect(await repo.addDatasetItem(ds.id, "trace-1", WS)).toBe(true);
    const again = await onlyItem(ds.id);
    expect(again.detail.version).toBe(2);
    expect(again.item.split).toBe("regression");
    await repo.removeDatasetItem(ds.id, "absent", WS);
    expect((await repo.getDataset(ds.id, WS))!.version).toBe(2);
    await repo.removeDatasetItem(ds.id, "trace-1", WS);
    expect((await repo.getDataset(ds.id, WS))!.version).toBe(3);
  });

  it("a run keeps naming the version it ran after the dataset moves on", async () => {
    const ds = await repo.createDataset("run-version", WS);
    await repo.addSyntheticDatasetItem(ds.id, "in", "out", WS);
    const at = (await repo.getDataset(ds.id, WS))!.version;
    const run = await repo.createExperimentRun(
      {
        datasetId: ds.id,
        name: "baseline",
        mode: "external",
        variant: { name: "baseline" },
        datasetVersion: at,
        heldOut: { seed: "s1", count: 1, itemTraceIds: ["x"] },
        status: "running",
        truncated: false,
        createdBy: "u",
        items: [],
      },
      WS,
    );
    await repo.addSyntheticDatasetItem(ds.id, "in-2", "out-2", WS);
    expect((await repo.getDataset(ds.id, WS))!.version).toBe(at + 1);
    const stored = await repo.getExperimentRun(run.id, WS);
    expect(stored!.datasetVersion).toBe(at);
    expect(stored!.heldOut).toEqual({ seed: "s1", count: 1, itemTraceIds: ["x"] });
    expect(stored!.mode).toBe("external");
    expect(stored!.status).toBe("running");
    expect(stored).not.toHaveProperty("finishedAt");
  });

  it("concurrent adds each make their own version", async () => {
    const ds = await repo.createDataset("concurrent", WS);
    await Promise.all(
      Array.from({ length: 10 }, (_, i) => repo.addSyntheticDatasetItem(ds.id, `in-${i}`, "out", WS)),
    );
    const detail = await repo.getDataset(ds.id, WS);
    expect(detail!.items).toHaveLength(10);
    expect(detail!.version).toBe(11);
  });

  it("a dataset of another workspace is not bumped or read", async () => {
    const ds = await repo.createDataset("tenant", WS);
    expect(await repo.addSyntheticDatasetItem(ds.id, "in", "out", "ws-other")).toBe(false);
    expect((await repo.getDataset(ds.id, WS))!.version).toBe(1);
    expect(await repo.getDataset(ds.id, "ws-other")).toBeNull();
  });
});

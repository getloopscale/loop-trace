import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { createSpanRepository, migrateLatest } from "@looptrace/core/infra";
import type { Span } from "@looptrace/core";
import type { ChatClient, ChatMessage } from "@looptrace/core/provider";
import { SyntheticCaseJobRegistry } from "@looptrace/core/evaluation";
import type pg from "pg";

import { createApp } from "./app.js";

// #78 through the HTTP surface on a real Postgres: a job seeded from stored traces writes dataset
// items that name their seed, with the input redacted, and never into the fixed split.

const PG_URI = process.env["LOOPTRACE_PG_URI"];
const suite = PG_URI ? describe : describe.skip;

type Json = Record<string, unknown>;

const TOKEN = "ghp_aBcDeFgHiJkLmNoPqRsTuVwXyZ0123456789";

/** Answers with a variation that copies the seed input it was sent, the way a careless model would. */
const copyingModel: ChatClient = {
  ask: async (messages: ChatMessage[]) => {
    const sent = JSON.parse(messages[messages.length - 1]!.content) as { seed: { input: string }; variation: number };
    return JSON.stringify({
      persona: `persona ${sent.variation}`,
      constraints: ["two steps at most"],
      goal: "reach the same outcome",
      input: `${sent.seed.input} (variation ${sent.variation})`,
    });
  },
};

/** Answers with an input carrying a token, as a model that made one up would. */
const leakingModel: ChatClient = {
  ask: async () => JSON.stringify({ persona: "ops", constraints: [], goal: "push", input: `push with ${TOKEN}` }),
};

function seedSpans(traceId: string, input: string): Span[] {
  const now = BigInt(Date.now()) * 1_000_000n;
  return [
    {
      spanId: `${traceId}-root`,
      traceId,
      name: "invoke_agent support",
      startTimeUnixNano: String(now),
      endTimeUnixNano: String(now + 50_000_000n),
      inputValue: input,
      outputValue: `answered ${traceId}`,
      statusCode: "OK",
    },
    {
      spanId: `${traceId}-tool`,
      traceId,
      parentSpanId: `${traceId}-root`,
      name: "execute_tool lookup_order",
      startTimeUnixNano: String(now + 1_000_000n),
      endTimeUnixNano: String(now + 2_000_000n),
      toolName: "lookup_order",
      attributes: { "gen_ai.operation.name": "execute_tool", "gen_ai.tool.name": "lookup_order" },
    },
  ];
}

suite("synthetic cases from traces (integration, #78)", () => {
  let pool: pg.Pool;
  let repo: ReturnType<typeof createSpanRepository>["repo"];

  beforeAll(async () => {
    const made = createSpanRepository(PG_URI as string);
    pool = made.pool;
    repo = made.repo;
    await migrateLatest(pool);
  });

  beforeEach(async () => {
    await pool.query("TRUNCATE dataset_items, datasets, spans, traces, sessions");
  });

  afterAll(async () => {
    await pool.end();
  });

  function appWith(model: ChatClient | null): ReturnType<typeof createApp> {
    return createApp(repo, undefined, {}, undefined, undefined, undefined, undefined, undefined, undefined, undefined, {
      registry: new SyntheticCaseJobRegistry(),
      model,
    });
  }

  async function call(app: ReturnType<typeof createApp>, method: string, path: string, body?: unknown): Promise<{ status: number; json: Json }> {
    const res = await app.request(`http://x${path}`, {
      method,
      headers: { "content-type": "application/json" },
      ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
    });
    return { status: res.status, json: (await res.json()) as Json };
  }

  function period(): { from: string; to: string } {
    return { from: new Date(Date.now() - 3_600_000).toISOString(), to: new Date(Date.now() + 3_600_000).toISOString() };
  }

  async function finished(app: ReturnType<typeof createApp>, datasetId: string, jobId: string): Promise<Json> {
    for (let i = 0; i < 200; i += 1) {
      const res = await call(app, "GET", `/v1/datasets/${datasetId}/synthetic-jobs/${jobId}`);
      expect(res.status).toBe(200);
      if (res.json["status"] === "completed" || res.json["status"] === "failed") return res.json;
      await new Promise((r) => setTimeout(r, 25));
    }
    throw new Error(`job ${jobId} did not finish`);
  }

  it("a job over 5 seed traces with count 10 writes 10 items, each naming its seed and source synthetic", async () => {
    const seeds = Array.from({ length: 5 }, (_, i) => `seed-${i}`);
    for (const id of seeds) await repo.save(seedSpans(id, `where is order ${id}?`));
    const app = appWith(copyingModel);
    const datasetId = (await call(app, "POST", "/v1/datasets", { name: "synthetic-support" })).json["id"] as string;

    const started = await call(app, "POST", `/v1/datasets/${datasetId}/synthetic-jobs`, {
      split: "synthetic",
      count: 10,
      source: { ...period(), spanQuery: "kind:tool" },
    });
    expect(started.status).toBe(202);
    expect(started.json["status"]).toBe("queued");
    const job = await finished(app, datasetId, started.json["id"] as string);
    expect(job).toMatchObject({ status: "completed", requested: 10, seeds: 5, written: 10, errors: 0 });

    const detail = await call(app, "GET", `/v1/datasets/${datasetId}`);
    const items = detail.json["items"] as Array<{ traceId: string; inputSnapshot: string; split: string; expected: Json; metadata: Json }>;
    expect(items).toHaveLength(10);
    for (const item of items) {
      expect(item.traceId).toMatch(/^synthetic-/);
      expect(item.split).toBe("synthetic");
      expect(item.metadata["source"]).toBe("synthetic");
      expect(seeds).toContain(item.metadata["seedTraceId"]);
      expect(item.expected).toEqual({
        tools: ["lookup_order"],
        outcome: { status: "OK", output: `answered ${item.metadata["seedTraceId"] as string}` },
      });
    }
    expect(new Set(items.map((i) => i.metadata["seedTraceId"])).size).toBe(5);
  });

  it("an item seeded from a trace with a token in its input stores the redacted text", async () => {
    await repo.save(seedSpans("with-token", `deploy with ${TOKEN} please`));
    for (const model of [copyingModel, leakingModel]) {
      const app = appWith(model);
      const datasetId = (await call(app, "POST", "/v1/datasets", { name: `redacted-${model === copyingModel ? "copy" : "leak"}` })).json["id"] as string;
      const started = await call(app, "POST", `/v1/datasets/${datasetId}/synthetic-jobs`, { split: "synthetic", count: 1, source: period() });
      expect(started.status).toBe(202);
      expect((await finished(app, datasetId, started.json["id"] as string))["written"]).toBe(1);
      const detail = await call(app, "GET", `/v1/datasets/${datasetId}`);
      const stored = JSON.stringify(detail.json["items"]);
      expect(stored).not.toContain(TOKEN);
      expect(stored).toContain("[REDACTED]");
    }
  });

  it("a job asked to write into fixed is refused", async () => {
    await repo.save(seedSpans("s", "hello"));
    const app = appWith(copyingModel);
    const datasetId = (await call(app, "POST", "/v1/datasets", { name: "fixed-refused" })).json["id"] as string;
    const res = await call(app, "POST", `/v1/datasets/${datasetId}/synthetic-jobs`, { split: "fixed", count: 1, source: period() });
    expect(res.status).toBe(400);
    expect(res.json["code"]).toBe("SPLIT_NOT_ALLOWED");
    expect((await call(app, "GET", `/v1/datasets/${datasetId}`)).json["items"]).toEqual([]);
  });

  it("without a model the job fails with the reason and writes nothing", async () => {
    await repo.save(seedSpans("s", "hello"));
    const app = appWith(null);
    const datasetId = (await call(app, "POST", "/v1/datasets", { name: "no-model" })).json["id"] as string;
    const started = await call(app, "POST", `/v1/datasets/${datasetId}/synthetic-jobs`, { split: "synthetic", count: 2, source: period() });
    expect(started.status).toBe(202);
    const job = await finished(app, datasetId, started.json["id"] as string);
    expect(job["status"]).toBe("failed");
    expect(job["errorMessage"]).toMatch(/LOOPTRACE_JUDGE_BASE_URL/);
    expect((await call(app, "GET", `/v1/datasets/${datasetId}`)).json["items"]).toEqual([]);
  });

  it("answers 404 for a dataset that does not exist, and for a job of another dataset", async () => {
    const app = appWith(copyingModel);
    const missing = "00000000-0000-4000-8000-000000000099";
    expect((await call(app, "POST", `/v1/datasets/${missing}/synthetic-jobs`, { split: "synthetic", count: 1, source: period() })).status).toBe(404);
    const a = (await call(app, "POST", "/v1/datasets", { name: "a" })).json["id"] as string;
    const b = (await call(app, "POST", "/v1/datasets", { name: "b" })).json["id"] as string;
    const started = await call(app, "POST", `/v1/datasets/${a}/synthetic-jobs`, { split: "synthetic", count: 1, source: period() });
    expect((await call(app, "GET", `/v1/datasets/${b}/synthetic-jobs/${started.json["id"] as string}`)).status).toBe(404);
  });
});

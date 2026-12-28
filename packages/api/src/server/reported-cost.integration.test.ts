import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import type { SpanRepository } from "@looptrace/core";
import { createSpanRepository, migrateLatest } from "@looptrace/core/infra";
import type pg from "pg";

import { createApp } from "./app.js";
import { spanCostsIgnored } from "./metrics.js";

const PG_URI = process.env["LOOPTRACE_PG_URI"];
const suite = PG_URI ? describe : describe.skip;

type OtlpValue = { stringValue: string } | { doubleValue: number } | { intValue: string };

function span(
  traceId: string,
  spanId: string,
  attributes: Record<string, OtlpValue>,
  parentSpanId?: string,
): Record<string, unknown> {
  return {
    traceId,
    spanId,
    ...(parentSpanId !== undefined ? { parentSpanId } : {}),
    name: "llm call",
    startTimeUnixNano: "1700000000000000000",
    endTimeUnixNano: "1700000000100000000",
    attributes: Object.entries(attributes).map(([key, value]) => ({ key, value })),
  };
}

function envelope(spans: Record<string, unknown>[]): string {
  return JSON.stringify({ resourceSpans: [{ scopeSpans: [{ spans }] }] });
}

interface ListedTrace {
  traceId: string;
  costUsd?: number;
  costSource?: string;
}

suite("a span's reported cost (gen_ai.usage.cost)", () => {
  let app: ReturnType<typeof createApp>;
  let repo: SpanRepository;
  let pool: pg.Pool;

  beforeAll(async () => {
    const created = createSpanRepository(PG_URI as string);
    repo = created.repo;
    pool = created.pool;
    await migrateLatest(pool);
    app = createApp(repo);
  });

  beforeEach(async () => {
    await pool.query("TRUNCATE spans, traces, sessions");
    spanCostsIgnored.reset();
  });

  afterAll(async () => {
    await pool.end();
  });

  async function ingest(spans: Record<string, unknown>[]): Promise<unknown> {
    const res = await app.request("/v1/traces", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: envelope(spans),
    });
    expect(res.status).toBe(200);
    return res.json();
  }

  async function listed(traceId: string): Promise<ListedTrace | undefined> {
    const res = await app.request("/v1/traces");
    expect(res.status).toBe(200);
    const body = (await res.json()) as { traces: ListedTrace[] };
    return body.traces.find((t) => t.traceId === traceId);
  }

  async function detail(traceId: string): Promise<{ costUsd?: number; costSource?: string }> {
    const res = await app.request(`/v1/traces/${traceId}`);
    expect(res.status).toBe(200);
    return (await res.json()) as { costUsd?: number; costSource?: string };
  }

  it("shows the reported cost of a model the price table does not know", async () => {
    await ingest([
      span("c0a1", "c0b1", {
        "gen_ai.request.model": { stringValue: "model-the-price-table-does-not-know" },
        "gen_ai.usage.input_tokens": { intValue: "1000" },
        "gen_ai.usage.output_tokens": { intValue: "500" },
        "gen_ai.usage.cost": { doubleValue: 0.42 },
      }),
    ]);

    expect(await listed("c0a1")).toMatchObject({ costUsd: 0.42, costSource: "reported" });
    expect(await detail("c0a1")).toMatchObject({ costUsd: 0.42, costSource: "reported" });
    expect((await repo.getBySpanId("c0b1"))?.reportedCostUsd).toBe(0.42);
  });

  it("sums a reported span and an estimated span of one trace and says mixed", async () => {
    // claude-haiku-4 lists at $1 input / $5 output per 1M tokens: 1M input tokens cost $1.
    await ingest([
      span("c0a2", "c0b2", {
        "gen_ai.request.model": { stringValue: "model-the-price-table-does-not-know" },
        "gen_ai.usage.cost": { doubleValue: 0.25 },
      }),
      span(
        "c0a2",
        "c0b3",
        {
          "gen_ai.request.model": { stringValue: "claude-haiku-4" },
          "gen_ai.usage.input_tokens": { intValue: "1000000" },
          "gen_ai.usage.output_tokens": { intValue: "0" },
        },
        "c0b2",
      ),
    ]);

    expect(await listed("c0a2")).toMatchObject({ costUsd: 1.25, costSource: "mixed" });
    expect(await detail("c0a2")).toMatchObject({ costUsd: 1.25, costSource: "mixed" });
  });

  it("prefers the reported cost over the price table for a model the table knows", async () => {
    await ingest([
      span("c0a3", "c0b4", {
        "gen_ai.request.model": { stringValue: "claude-haiku-4" },
        "gen_ai.usage.input_tokens": { intValue: "1000000" },
        "gen_ai.usage.cost": { doubleValue: 0.1 },
      }),
    ]);

    expect(await listed("c0a3")).toMatchObject({ costUsd: 0.1, costSource: "reported" });
  });

  it("stores no cost for a negative or non-numeric value and counts it in the ingest result", async () => {
    const result = await ingest([
      span("c0a4", "c0b5", {
        "gen_ai.request.model": { stringValue: "model-the-price-table-does-not-know" },
        "gen_ai.usage.cost": { doubleValue: -1 },
      }),
      span("c0a4", "c0b6", {
        "gen_ai.request.model": { stringValue: "model-the-price-table-does-not-know" },
        "gen_ai.usage.cost": { stringValue: "a lot" },
      }),
    ]);

    expect(result).toEqual({
      partialSuccess: {
        rejectedSpans: 0,
        errorMessage:
          "2 spans reported a gen_ai.usage.cost that is not a non-negative number; the value was ignored",
      },
    });
    expect(spanCostsIgnored.value).toBe(2);
    const stored = await repo.getBySpanId("c0b5");
    expect(stored?.reportedCostUsd).toBeUndefined();
    expect(stored?.attributes?.["gen_ai.usage.cost"]).toBeUndefined();
    expect(await listed("c0a4")).toMatchObject({ costUsd: 0, costSource: "estimated" });
  });

  it("keeps the estimate and says estimated for a trace with no reported cost", async () => {
    await ingest([
      span("c0a5", "c0b7", {
        "gen_ai.request.model": { stringValue: "claude-haiku-4" },
        "gen_ai.usage.input_tokens": { intValue: "1000000" },
      }),
    ]);

    expect(await listed("c0a5")).toMatchObject({ costUsd: 1, costSource: "estimated" });
    expect(await detail("c0a5")).toMatchObject({ costUsd: 1, costSource: "estimated" });
  });
});

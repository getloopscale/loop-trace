import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { createSpanRepository, migrateLatest } from "@looptrace/core/infra";
import type pg from "pg";

import { createApp } from "./app.js";

// #126: a trace's status is the status of its root spans. An agent whose tool call failed and
// that went on to finish has an OK root and an ERROR child: the run is `ok`, and the failed step
// stays visible as `errorSpanCount`. Until a root span is stored, any errored span makes it `error`.

const PG_URI = process.env["LOOPTRACE_PG_URI"];
const suite = PG_URI ? describe : describe.skip;

const OTLP_OK = 1;
const OTLP_ERROR = 2;
const SESSION = "session-trace-status";

type Json = Record<string, unknown>;

interface OtlpSpan {
  spanId: string;
  parentSpanId?: string;
  statusCode?: number;
}

function envelope(traceId: string, spans: OtlpSpan[]): string {
  const start = BigInt(Date.now() - 60_000) * 1_000_000n;
  return JSON.stringify({
    resourceSpans: [
      {
        scopeSpans: [
          {
            spans: spans.map((s, i) => ({
              traceId,
              spanId: s.spanId,
              ...(s.parentSpanId ? { parentSpanId: s.parentSpanId } : {}),
              name: s.parentSpanId ? "shell step" : "builder pass",
              startTimeUnixNano: (start + BigInt(i) * 1_000_000n).toString(),
              endTimeUnixNano: (start + 1_000_000_000n).toString(),
              ...(s.statusCode != null ? { status: { code: s.statusCode } } : {}),
              attributes: [{ key: "session.id", value: { stringValue: SESSION } }],
            })),
          },
        ],
      },
    ],
  });
}

suite("a trace's status follows its root spans (integration, #126)", () => {
  let app: ReturnType<typeof createApp>;
  let pool: pg.Pool;

  beforeAll(async () => {
    const created = createSpanRepository(PG_URI as string);
    pool = created.pool;
    await migrateLatest(pool);
    app = createApp(created.repo);
  });

  beforeEach(async () => {
    await pool.query("TRUNCATE spans, traces, sessions");
  });

  afterAll(async () => {
    await pool.end();
  });

  async function ingest(traceId: string, spans: OtlpSpan[]): Promise<void> {
    const res = await app.request("/v1/traces", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: envelope(traceId, spans),
    });
    expect(res.status).toBe(200);
  }

  async function get(path: string): Promise<Json> {
    const res = await app.request(path);
    expect(res.status, path).toBe(200);
    return (await res.json()) as Json;
  }

  async function listed(traceId: string): Promise<Json> {
    const { traces } = (await get("/v1/traces")) as { traces: Json[] };
    const item = traces.find((t) => t["traceId"] === traceId);
    expect(item, `${traceId} is not in GET /v1/traces`).toBeDefined();
    return item!;
  }

  it("an OK root with one ERROR child is ok everywhere and counts one errored span", async () => {
    await ingest("t-recovered", [
      { spanId: "0000000000000001", statusCode: OTLP_OK },
      { spanId: "0000000000000002", parentSpanId: "0000000000000001", statusCode: OTLP_ERROR },
      { spanId: "0000000000000003", parentSpanId: "0000000000000001", statusCode: OTLP_OK },
    ]);

    const item = await listed("t-recovered");
    expect(item["statusCode"]).toBe("ok");
    expect(item["errorSpanCount"]).toBe(1);

    const errorOnly = (await get("/v1/traces?status=error")) as { traces: Json[] };
    expect(errorOnly.traces.map((t) => t["traceId"])).not.toContain("t-recovered");

    const record = await get("/v1/traces/t-recovered");
    expect(record["errorSpanCount"]).toBe(1);

    const overview = (await get("/v1/metrics/observability?range=24h")) as { traffic: Json[] };
    const errors = overview.traffic.reduce((n, b) => n + (b["errorCount"] as number), 0);
    const total = overview.traffic.reduce((n, b) => n + (b["traceCount"] as number), 0);
    expect(total).toBe(1);
    expect(errors).toBe(0);

    const session = await get(`/v1/sessions/${SESSION}`);
    expect(session["errorRate"]).toBe(0);
  });

  it("an ERROR root is error", async () => {
    await ingest("t-failed", [
      { spanId: "0000000000000011", statusCode: OTLP_ERROR },
      { spanId: "0000000000000012", parentSpanId: "0000000000000011", statusCode: OTLP_OK },
    ]);

    const item = await listed("t-failed");
    expect(item["statusCode"]).toBe("error");
    expect(item["errorSpanCount"]).toBe(1);

    const session = await get(`/v1/sessions/${SESSION}`);
    expect(session["errorRate"]).toBe(1);
  });

  it("before its root arrives, an errored span makes the trace error, and the root decides once stored", async () => {
    await ingest("t-children-first", [
      { spanId: "0000000000000022", parentSpanId: "0000000000000021", statusCode: OTLP_ERROR },
    ]);
    expect((await listed("t-children-first"))["statusCode"]).toBe("error");

    await ingest("t-children-first", [{ spanId: "0000000000000021", statusCode: OTLP_OK }]);
    const item = await listed("t-children-first");
    expect(item["statusCode"]).toBe("ok");
    expect(item["errorSpanCount"]).toBe(1);
  });

  it("a trace with no errored span reports errorSpanCount 0", async () => {
    await ingest("t-clean", [{ spanId: "0000000000000031", statusCode: OTLP_OK }]);
    const item = await listed("t-clean");
    expect(item["statusCode"]).toBe("ok");
    expect(item["errorSpanCount"]).toBe(0);
    expect((await get("/v1/traces/t-clean"))["errorSpanCount"]).toBe(0);
  });
});

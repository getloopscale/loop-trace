import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";

import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import {
  EvaluatorRunJobRegistry,
  type AuthVerifier,
  type EngineDeps,
  type Principal,
} from "@looptrace/core";
import { createSpanRepository, evaluatorRepoFromPool, migrateLatest } from "@looptrace/core/infra";
import type pg from "pg";

import { createApp } from "../app.js";
import { buildMonitorAlertDeps, runMonitorAlertPass, type MonitorAlertDeps } from "./monitor-alerts.js";

const PG_URI = process.env["LOOPTRACE_PG_URI"];
const suite = PG_URI ? describe : describe.skip;

const WS = "ws-monitor-filter";
const OTHER_WS = "ws-monitor-filter-other";
const ALL = ["observability:read", "observability:write", "observability:delete"];
const principal = (workspaceId: string): Principal => ({ workspaceId, userId: "u", role: "member", scopes: ALL });
const verifier: AuthVerifier = {
  resolvePrincipal: async (t) => (t === "a" ? principal(WS) : t === "b" ? principal(OTHER_WS) : null),
  verify: async (t) => t === "a" || t === "b",
};

const V2 = [{ attribute: "agent.version", op: "eq", value: "v2" }];

/** A webhook receiver that keeps the parsed bodies it was sent. */
class Receiver {
  readonly bodies: { data: { traceIds: string[]; evaluatedCount?: number; breachCount?: number } }[] = [];
  private server: Server | undefined;

  async start(): Promise<string> {
    this.server = createServer((req, res) => {
      let body = "";
      req.setEncoding("utf8");
      req.on("data", (chunk: string) => (body += chunk));
      req.on("end", () => {
        this.bodies.push(JSON.parse(body) as Receiver["bodies"][number]);
        res.statusCode = 200;
        res.end();
      });
    });
    await new Promise<void>((resolve) => this.server!.listen(0, "127.0.0.1", resolve));
    return `http://127.0.0.1:${(this.server.address() as AddressInfo).port}/hook`;
  }

  async stop(): Promise<void> {
    await new Promise<void>((resolve) => this.server?.close(() => resolve()));
  }
}

suite("monitor filtered on a span attribute (integration, #115)", () => {
  let pool: pg.Pool;
  let app: ReturnType<typeof createApp>;
  let spanRepo: ReturnType<typeof createSpanRepository>["repo"];
  let evaluatorRepo: ReturnType<typeof evaluatorRepoFromPool>;
  let alerts: MonitorAlertDeps;
  const receiver = new Receiver();
  let hookUrl: string;

  beforeAll(async () => {
    hookUrl = await receiver.start();
    const made = createSpanRepository(PG_URI as string);
    pool = made.pool;
    spanRepo = made.repo;
    await migrateLatest(pool);
    evaluatorRepo = evaluatorRepoFromPool(pool);
    const engine: EngineDeps = { evaluatorRepo, spanRepo, judge: null, backfillMax: 500 };
    app = createApp(
      spanRepo,
      undefined,
      { verifier, requireCredential: true },
      {
        repo: evaluatorRepo,
        engine,
        runJobs: new EvaluatorRunJobRegistry(),
        webhookTargets: { allowlist: ["127.0.0.1"], resolve: async (host: string) => [host] },
      },
    );
    alerts = buildMonitorAlertDeps(pool, { allowlist: ["127.0.0.1"], retryDelayMs: () => 0 });
  });

  beforeEach(async () => {
    await pool.query(
      "TRUNCATE spans, traces, sessions, evaluators, monitors, span_evaluations, monitor_webhook_deliveries",
    );
    receiver.bodies.length = 0;
  });

  afterAll(async () => {
    await receiver.stop();
    await pool.end();
  });

  const req = (method: string, path: string, body?: unknown, token = "a") =>
    app.request(`http://x${path}`, {
      method,
      headers: {
        authorization: `Bearer ${token}`,
        ...(body !== undefined ? { "content-type": "application/json" } : {}),
      },
      ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
    });

  async function createEvaluator(): Promise<string> {
    const res = await req("POST", "/v1/evaluators", { name: "outcome", kind: "rule", config: { predicate: "" } });
    expect(res.status).toBe(200);
    return ((await res.json()) as { id: string }).id;
  }

  async function createMonitor(body: Record<string, unknown>): Promise<{ id: string; filter?: unknown }> {
    const res = await req("POST", "/v1/monitors", body);
    expect(res.status, await res.clone().text()).toBe(200);
    return (await res.json()) as { id: string; filter?: unknown };
  }

  /**
   * A trace whose agent span carries `agent.version`, and whose verdict is written on another span
   * of it, as a customer that reports `eval.<name>.*` on a span of its own does.
   */
  async function pass(traceId: string, version: string | null, label: string, workspaceId = WS): Promise<void> {
    await spanRepo.save(
      [
        {
          spanId: `agent-${traceId}`,
          traceId,
          name: "agent",
          startTimeUnixNano: "1700000000000000000",
          endTimeUnixNano: "1700000000100000000",
          attributes: version === null ? {} : { "agent.version": version },
        } as never,
      ],
      workspaceId,
    );
    await evaluatorRepo.writeVerdict(workspaceId, { spanId: `verdict-${traceId}`, traceId }, "outcome", { label });
  }

  it("counts only the verdicts of traces that carry the attribute, in every read of the monitor", async () => {
    const evaluatorId = await createEvaluator();
    const monitor = await createMonitor({ evaluatorId, operator: "label_eq", labelValue: "fail", filter: V2 });
    expect(monitor.filter).toEqual(V2);

    await pass("t-v2-fail", "v2", "fail");
    await pass("t-v2-pass", "v2", "pass");
    await pass("t-v1-fail", "v1", "fail");
    await pass("t-none-fail", null, "fail");
    // The same attribute in another workspace never qualifies a trace of this one.
    await pass("t-other-ws", "v2", "fail", OTHER_WS);

    const breaches = (await (await req("GET", `/v1/monitors/${monitor.id}/breaches`)).json()) as { traceIds: string[] };
    expect(breaches.traceIds).toEqual(["t-v2-fail"]);

    const window = (await (await req("GET", `/v1/monitors/${monitor.id}/breach-window?window=3600`)).json()) as {
      breachCount: number;
      evaluatedCount: number;
    };
    expect(window).toMatchObject({ breachCount: 1, evaluatedCount: 2 });
  });

  it("requires every clause, each held by any span of the trace", async () => {
    const evaluatorId = await createEvaluator();
    const monitor = await createMonitor({
      evaluatorId,
      operator: "label_eq",
      labelValue: "fail",
      filter: [
        { attribute: "agent.version", op: "anyOf", value: ["v2", "v3"] },
        { attribute: "agent.role", op: "eq", value: "builder" },
      ],
    });

    await pass("t-v3-builder", "v3", "fail");
    await pass("t-v2-reviewer", "v2", "fail");
    await pass("t-v1-builder", "v1", "fail");
    // The role is on a second span of the trace, not on the span that carries the version.
    for (const [traceId, role] of [["t-v3-builder", "builder"], ["t-v2-reviewer", "reviewer"], ["t-v1-builder", "builder"]]) {
      await spanRepo.save(
        [
          {
            spanId: `role-${traceId}`,
            traceId,
            name: "role",
            startTimeUnixNano: "1700000000000000000",
            endTimeUnixNano: "1700000000100000000",
            attributes: { "agent.role": role },
          } as never,
        ],
        WS,
      );
    }

    const breaches = (await (await req("GET", `/v1/monitors/${monitor.id}/breaches`)).json()) as { traceIds: string[] };
    expect(breaches.traceIds).toEqual(["t-v3-builder"]);
  });

  it("sends a single-trace breach only for a trace that carries the attribute", async () => {
    const evaluatorId = await createEvaluator();
    await createMonitor({ evaluatorId, operator: "label_eq", labelValue: "fail", filter: V2, webhookUrl: hookUrl });

    await pass("t-v1-fail", "v1", "fail");
    await pass("t-v2-fail", "v2", "fail");
    await runMonitorAlertPass(alerts);

    expect(receiver.bodies.map((b) => b.data.traceIds)).toEqual([["t-v2-fail"]]);
  });

  it("fills a rate window with the traces that carry the attribute alone", async () => {
    const evaluatorId = await createEvaluator();
    await createMonitor({
      evaluatorId,
      operator: "label_eq",
      labelValue: "fail",
      filter: [{ attribute: "agent.version", op: "anyOf", value: ["v2", "v3"] }],
      windowSize: 2,
      rateThreshold: 0.5,
      webhookUrl: hookUrl,
    });

    // The failures of v1 would fill the window and breach it, if they counted.
    await pass("t-v1-a", "v1", "fail");
    await pass("t-v1-b", "v1", "fail");
    await pass("t-v2-a", "v2", "pass");
    await runMonitorAlertPass(alerts);
    expect(receiver.bodies).toHaveLength(0);

    await pass("t-v3-b", "v3", "fail");
    await runMonitorAlertPass(alerts);
    expect(receiver.bodies).toHaveLength(1);
    expect(receiver.bodies[0]!.data).toMatchObject({ evaluatedCount: 2, breachCount: 1, traceIds: ["t-v3-b"] });
  });

  it("keeps two monitors that differ only by their filter, and a repeated post of one is still one", async () => {
    const evaluatorId = await createEvaluator();
    const base = { evaluatorId, operator: "label_eq", labelValue: "fail" };
    const unfiltered = await createMonitor(base);
    const v2 = await createMonitor({ ...base, filter: V2 });
    const v2Again = await createMonitor({ ...base, filter: V2 });

    expect(v2.id).not.toBe(unfiltered.id);
    expect(v2Again.id).toBe(v2.id);
    expect(unfiltered.filter).toEqual([]);
    const listed = (await (await req("GET", "/v1/monitors")).json()) as { monitors: { id: string; filter: unknown }[] };
    expect(listed.monitors.map((m) => m.filter).sort((a, b) => JSON.stringify(a).localeCompare(JSON.stringify(b)))).toEqual([
      [],
      V2,
    ]);
  });

  it("refuses an invalid filter with 400 and stores nothing", async () => {
    const evaluatorId = await createEvaluator();
    const invalid: unknown[] = [
      [{ attribute: "agent version", op: "eq", value: "v2" }],
      [{ attribute: "", op: "eq", value: "v2" }],
      [{ attribute: "a".repeat(129), op: "eq", value: "v2" }],
      [{ attribute: "agent.version", op: "eq", value: ["v2"] }],
      [{ attribute: "agent.version", op: "anyOf", value: "v2" }],
      [{ attribute: "agent.version", op: "anyOf", value: [] }],
      [{ attribute: "agent.version", op: "anyOf", value: Array.from({ length: 51 }, (_, i) => `v${i}`) }],
      [{ attribute: "agent.version", op: "contains", value: "v2" }],
      [{ attribute: "agent.version", op: "eq", value: "v2", extra: 1 }],
      { attribute: "agent.version", op: "eq", value: "v2" },
    ];
    for (const filter of invalid) {
      const res = await req("POST", "/v1/monitors", { evaluatorId, operator: "label_eq", labelValue: "fail", filter });
      expect(res.status, JSON.stringify(filter)).toBe(400);
      const body: unknown = await res.json();
      expect(JSON.stringify(body), JSON.stringify(filter)).toContain("filter");
    }
    const listed = (await (await req("GET", "/v1/monitors")).json()) as { monitors: unknown[] };
    expect(listed.monitors).toHaveLength(0);
  });
});

import { createHmac } from "node:crypto";
import { createServer, type IncomingHttpHeaders, type Server } from "node:http";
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

const WS = "ws-alerts";
const OTHER_WS = "ws-alerts-other";

function verifierFor(map: Record<string, Principal>): AuthVerifier {
  return {
    resolvePrincipal: async (t) => map[t] ?? null,
    verify: async (t) => map[t] !== undefined,
  };
}
const ALL = ["observability:read", "observability:write", "observability:delete"];
const principal = (workspaceId: string): Principal => ({ workspaceId, userId: "u", role: "member", scopes: ALL });

interface Received {
  headers: IncomingHttpHeaders;
  body: string;
}

/** A local webhook receiver that answers with the next status in `statuses` (the last one repeats). */
class Receiver {
  readonly received: Received[] = [];
  statuses: number[] = [200];
  private server: Server | undefined;

  async start(): Promise<string> {
    this.server = createServer((req, res) => {
      let body = "";
      req.setEncoding("utf8");
      req.on("data", (chunk: string) => (body += chunk));
      req.on("end", () => {
        this.received.push({ headers: req.headers, body });
        const status = this.statuses.length > 1 ? this.statuses.shift()! : this.statuses[0]!;
        res.statusCode = status;
        res.end();
      });
    });
    await new Promise<void>((resolve) => this.server!.listen(0, "127.0.0.1", resolve));
    const { port } = this.server.address() as AddressInfo;
    return `http://127.0.0.1:${port}/hook`;
  }

  async stop(): Promise<void> {
    await new Promise<void>((resolve) => this.server?.close(() => resolve()));
  }
}

/** The Standard Webhooks signature, computed here from the specification rather than by the code under test. */
function expectedSignature(secret: string, id: string, timestamp: string, body: string): string {
  const key = Buffer.from(secret.slice("whsec_".length), "base64");
  return `v1,${createHmac("sha256", key).update(`${id}.${timestamp}.${body}`).digest("base64")}`;
}

suite("monitor breach webhooks (integration)", () => {
  let pool: pg.Pool;
  let app: ReturnType<typeof createApp>;
  let evaluatorRepo: ReturnType<typeof evaluatorRepoFromPool>;
  let alerts: MonitorAlertDeps;
  const receiver = new Receiver();
  let hookUrl: string;

  beforeAll(async () => {
    hookUrl = await receiver.start();
    const made = createSpanRepository(PG_URI as string);
    pool = made.pool;
    await migrateLatest(pool);
    evaluatorRepo = evaluatorRepoFromPool(pool);
    const engine: EngineDeps = { evaluatorRepo, spanRepo: made.repo, judge: null, backfillMax: 500 };
    const webhookTargets = {
      allowlist: ["127.0.0.1"],
      // A name that resolves to the cloud metadata address, as a hostile DNS record would.
      resolve: async (host: string) => (host === "metadata.attacker.test" ? ["169.254.169.254"] : [host]),
    };
    app = createApp(
      made.repo,
      undefined,
      { verifier: verifierFor({ a: principal(WS), b: principal(OTHER_WS) }), requireCredential: true },
      { repo: evaluatorRepo, engine, runJobs: new EvaluatorRunJobRegistry(), webhookTargets },
    );
    alerts = buildMonitorAlertDeps(pool, { allowlist: ["127.0.0.1"], retryDelayMs: () => 0 });
  });

  beforeEach(async () => {
    await pool.query(
      "TRUNCATE spans, traces, sessions, evaluators, monitors, span_evaluations, monitor_webhook_deliveries",
    );
    receiver.received.length = 0;
    receiver.statuses = [200];
  });

  afterAll(async () => {
    await receiver.stop();
    await pool.end();
  });

  const req = (method: string, path: string, token: string, body?: unknown) =>
    app.request(`http://x${path}`, {
      method,
      headers: {
        authorization: `Bearer ${token}`,
        ...(body !== undefined ? { "content-type": "application/json" } : {}),
      },
      ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
    });

  async function createEvaluator(name = "outcome"): Promise<string> {
    const res = await req("POST", "/v1/evaluators", "a", { name, kind: "rule", config: { predicate: "" } });
    expect(res.status).toBe(200);
    return ((await res.json()) as { id: string }).id;
  }

  async function verdict(traceId: string, label: string): Promise<void> {
    await evaluatorRepo.writeVerdict(WS, { spanId: `s-${traceId}`, traceId }, "outcome", { label });
  }

  it("delivers one signed POST for a breach, whose signature verifies, and never again", async () => {
    const evaluatorId = await createEvaluator();
    const created = await req("POST", "/v1/monitors", "a", {
      evaluatorId,
      operator: "label_eq",
      labelValue: "sent_back",
      severity: "critical",
      webhookUrl: hookUrl,
    });
    expect(created.status).toBe(200);
    const monitor = (await created.json()) as { id: string; webhookSecret?: string; webhookUrl?: string };
    expect(monitor.webhookUrl).toBe(hookUrl);
    expect(monitor.webhookSecret).toMatch(/^whsec_[A-Za-z0-9+/]+=*$/);
    const secret = monitor.webhookSecret!;

    // The secret is shown once: the listing never returns it.
    const listed = (await (await req("GET", "/v1/monitors", "a")).json()) as { monitors: Record<string, unknown>[] };
    expect(listed.monitors[0]).not.toHaveProperty("webhookSecret");
    expect(JSON.stringify(listed)).not.toContain(secret);

    await verdict("trace-ok", "approved");
    await verdict("trace-bad", "sent_back");
    await runMonitorAlertPass(alerts);

    expect(receiver.received).toHaveLength(1);
    const [hit] = receiver.received;
    const id = hit!.headers["webhook-id"] as string;
    const timestamp = hit!.headers["webhook-timestamp"] as string;
    expect(id).toBeTruthy();
    expect(Math.abs(Number(timestamp) - Date.now() / 1000)).toBeLessThan(60);
    expect(hit!.headers["content-type"]).toBe("application/json");
    expect(hit!.headers["webhook-signature"]).toBe(expectedSignature(secret, id, timestamp, hit!.body));

    const payload = JSON.parse(hit!.body) as {
      type: string;
      data: { monitorId: string; severity: string; labelValue: string; value: unknown; traceIds: string[] };
    };
    expect(payload.type).toBe("monitor.breached");
    expect(payload.data.monitorId).toBe(monitor.id);
    expect(payload.data.severity).toBe("critical");
    expect(payload.data.labelValue).toBe("sent_back");
    expect(payload.data.value).toBe("sent_back");
    expect(payload.data.traceIds).toEqual(["trace-bad"]);

    await runMonitorAlertPass(alerts);
    expect(receiver.received).toHaveLength(1);

    const history = await req("GET", `/v1/monitors/${monitor.id}/deliveries`, "a");
    expect(history.status).toBe(200);
    const { deliveries } = (await history.json()) as {
      deliveries: { id: string; status: string; attempts: number; lastResponseStatus: number }[];
    };
    expect(deliveries).toHaveLength(1);
    expect(deliveries[0]).toMatchObject({ id, status: "delivered", attempts: 1, lastResponseStatus: 200 });

    // Another workspace cannot read this monitor's history.
    expect((await req("GET", `/v1/monitors/${monitor.id}/deliveries`, "b")).status).toBe(404);
  });

  it("retries a delivery the receiver answered with 500, and stops once it answers 2xx", async () => {
    const evaluatorId = await createEvaluator();
    const created = await req("POST", "/v1/monitors", "a", {
      evaluatorId,
      operator: "label_eq",
      labelValue: "sent_back",
      webhookUrl: hookUrl,
    });
    const monitor = (await created.json()) as { id: string; webhookSecret: string };
    receiver.statuses = [500, 204];

    await verdict("trace-bad", "sent_back");
    await runMonitorAlertPass(alerts);
    expect(receiver.received).toHaveLength(1);
    let history = (await (await req("GET", `/v1/monitors/${monitor.id}/deliveries`, "a")).json()) as {
      deliveries: { status: string; attempts: number; lastResponseStatus: number }[];
    };
    expect(history.deliveries[0]).toMatchObject({ status: "pending", attempts: 1, lastResponseStatus: 500 });

    await runMonitorAlertPass(alerts);
    expect(receiver.received).toHaveLength(2);
    // The retry is the same message: same id, same body, signed again for its own timestamp.
    const [first, second] = receiver.received;
    expect(second!.headers["webhook-id"]).toBe(first!.headers["webhook-id"]);
    expect(second!.body).toBe(first!.body);
    expect(second!.headers["webhook-signature"]).toBe(
      expectedSignature(
        monitor.webhookSecret,
        second!.headers["webhook-id"] as string,
        second!.headers["webhook-timestamp"] as string,
        second!.body,
      ),
    );

    await runMonitorAlertPass(alerts);
    expect(receiver.received).toHaveLength(2);
    history = (await (await req("GET", `/v1/monitors/${monitor.id}/deliveries`, "a")).json()) as typeof history;
    expect(history.deliveries[0]).toMatchObject({ status: "delivered", attempts: 2, lastResponseStatus: 204 });
  });

  it("sends nothing more for a monitor deleted while its delivery waits for a retry", async () => {
    const evaluatorId = await createEvaluator();
    const created = await req("POST", "/v1/monitors", "a", {
      evaluatorId,
      operator: "label_eq",
      labelValue: "sent_back",
      webhookUrl: hookUrl,
    });
    const monitor = (await created.json()) as { id: string };
    receiver.statuses = [500];
    await verdict("trace-bad", "sent_back");
    await runMonitorAlertPass(alerts);
    expect(receiver.received).toHaveLength(1);

    expect((await req("DELETE", `/v1/monitors/${monitor.id}`, "a")).status).toBe(204);
    await runMonitorAlertPass(alerts);
    expect(receiver.received).toHaveLength(1);
    const left = await pool.query("SELECT count(*)::int AS n FROM monitor_webhook_deliveries");
    expect(left.rows[0]!["n"]).toBe(0);
  });

  it("refuses, when saved, a webhook URL that is or resolves to the metadata address", async () => {
    const evaluatorId = await createEvaluator();
    for (const webhookUrl of ["http://169.254.169.254/latest/meta-data", "https://metadata.attacker.test/hook"]) {
      const res = await req("POST", "/v1/monitors", "a", {
        evaluatorId,
        operator: "label_eq",
        labelValue: "sent_back",
        webhookUrl,
      });
      expect(res.status).toBe(400);
      expect(((await res.json()) as { code: string }).code).toBe("INVALID_WEBHOOK_URL");
    }
    const listed = (await (await req("GET", "/v1/monitors", "a")).json()) as { monitors: unknown[] };
    expect(listed.monitors).toHaveLength(0);
  });

  it("breaches a window monitor when the rate over the last N traces reaches its threshold, and not before", async () => {
    const evaluatorId = await createEvaluator();
    const created = await req("POST", "/v1/monitors", "a", {
      evaluatorId,
      operator: "label_eq",
      labelValue: "sent_back",
      windowSize: 4,
      rateThreshold: 0.5,
      webhookUrl: hookUrl,
    });
    expect(created.status).toBe(200);
    const monitor = (await created.json()) as { id: string; windowSize: number; rateThreshold: number };
    expect(monitor).toMatchObject({ windowSize: 4, rateThreshold: 0.5 });

    // Fewer than N traces: a rate of 1/2 is not a breach yet, the window is not full.
    await verdict("t1", "approved");
    await verdict("t2", "sent_back");
    await runMonitorAlertPass(alerts);
    await verdict("t3", "approved");
    await verdict("t4", "approved");
    // Full window, 1 of 4.
    await runMonitorAlertPass(alerts);
    expect(receiver.received).toHaveLength(0);

    // Last 4 are t2..t5: 2 of 4 = 0.5.
    await verdict("t5", "sent_back");
    await runMonitorAlertPass(alerts);
    expect(receiver.received).toHaveLength(1);
    const payload = JSON.parse(receiver.received[0]!.body) as {
      data: { value: number; rateThreshold: number; windowSize: number; evaluatedCount: number; traceIds: string[] };
    };
    expect(payload.data).toMatchObject({ value: 0.5, rateThreshold: 0.5, windowSize: 4, evaluatedCount: 4 });
    expect([...payload.data.traceIds].sort()).toEqual(["t2", "t5"]);

    // Still breached: no second notification for the same breach.
    await verdict("t6", "sent_back");
    await runMonitorAlertPass(alerts);
    expect(receiver.received).toHaveLength(1);

    // t6..t9 is 1 of 4: the monitor recovers. t8..t11 is 2 of 4 again: a new breach, a new notification.
    await verdict("t7", "approved");
    await verdict("t8", "approved");
    await verdict("t9", "approved");
    await runMonitorAlertPass(alerts);
    expect(receiver.received).toHaveLength(1);
    await verdict("t10", "sent_back");
    await verdict("t11", "sent_back");
    await runMonitorAlertPass(alerts);
    expect(receiver.received).toHaveLength(2);
  });
});

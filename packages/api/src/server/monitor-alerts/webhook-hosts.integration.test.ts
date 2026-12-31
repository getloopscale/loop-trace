/**
 * The webhook hosts a workspace allows (#119): saved through `/v1/webhook-hosts`, checked when a
 * monitor is saved and again before every send, one workspace's list never applying to another's.
 *
 * DNS is a function the tests control, so a name can answer with a public address at save time
 * and a private one at delivery, as a rebinding attacker's record would. The network POST is a
 * recorder too: the address checks all run before it, and they are what these tests are about.
 */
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
import type { WebhookPost } from "./webhook-sender.js";

const PG_URI = process.env["LOOPTRACE_PG_URI"];
const suite = PG_URI ? describe : describe.skip;

const WS_A = "ws-hosts-a";
const WS_B = "ws-hosts-b";
const HOST = "hooks.example.test";
const HOOK = `https://${HOST}/hook`;

function verifierFor(map: Record<string, Principal>): AuthVerifier {
  return {
    resolvePrincipal: async (t) => map[t] ?? null,
    verify: async (t) => map[t] !== undefined,
  };
}
const ALL = ["observability:read", "observability:write", "observability:delete"];
const principal = (workspaceId: string): Principal => ({ workspaceId, userId: "u", role: "member", scopes: ALL });

suite("webhook hosts a workspace allows (integration)", () => {
  let pool: pg.Pool;
  let app: ReturnType<typeof createApp>;
  let evaluatorRepo: ReturnType<typeof evaluatorRepoFromPool>;
  let alerts: MonitorAlertDeps;
  /** What each name resolves to now; tests change it between save and send. */
  let dns: Record<string, string[]>;
  const posted: { url: string; headers: Record<string, unknown> }[] = [];

  beforeAll(async () => {
    const made = createSpanRepository(PG_URI as string);
    pool = made.pool;
    await migrateLatest(pool);
    evaluatorRepo = evaluatorRepoFromPool(pool);
    const engine: EngineDeps = { evaluatorRepo, spanRepo: made.repo, judge: null, backfillMax: 500 };
    const resolve = async (host: string) => dns[host] ?? [];
    app = createApp(
      made.repo,
      undefined,
      { verifier: verifierFor({ a: principal(WS_A), b: principal(WS_B) }), requireCredential: true },
      {
        repo: evaluatorRepo,
        engine,
        runJobs: new EvaluatorRunJobRegistry(),
        webhookTargets: { allowlist: [], resolve },
      },
    );
    const post: WebhookPost = async (url, request) => {
      posted.push({ url: url.toString(), headers: request.headers });
      return { status: 200, error: null };
    };
    alerts = buildMonitorAlertDeps(pool, { allowlist: [], resolve, post, retryDelayMs: () => 0 });
  });

  beforeEach(async () => {
    await pool.query(
      "TRUNCATE spans, traces, sessions, evaluators, monitors, span_evaluations, monitor_webhook_deliveries, webhook_hosts",
    );
    dns = {
      [HOST]: ["93.184.215.14"],
      "other.example.test": ["93.184.215.15"],
      "metadata.attacker.test": ["169.254.169.254"],
      "mixed.attacker.test": ["93.184.215.14", "10.0.0.5"],
    };
    posted.length = 0;
  });

  afterAll(async () => {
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

  async function allow(token: string, host: string): Promise<Response> {
    return req("POST", "/v1/webhook-hosts", token, { host });
  }

  async function evaluatorIn(token: string): Promise<string> {
    const res = await req("POST", "/v1/evaluators", token, { name: "outcome", kind: "rule", config: { predicate: "" } });
    expect(res.status).toBe(200);
    return ((await res.json()) as { id: string }).id;
  }

  async function monitorIn(token: string, webhookUrl: string): Promise<Response> {
    return req("POST", "/v1/monitors", token, {
      evaluatorId: await evaluatorIn(token),
      operator: "label_eq",
      labelValue: "sent_back",
      webhookUrl,
    });
  }

  async function breach(workspaceId: string, traceId = "trace-bad"): Promise<void> {
    await evaluatorRepo.writeVerdict(workspaceId, { spanId: `s-${traceId}`, traceId }, "outcome", {
      label: "sent_back",
    });
  }

  async function deliveriesOf(token: string, monitorId: string) {
    const res = await req("GET", `/v1/monitors/${monitorId}/deliveries`, token);
    expect(res.status).toBe(200);
    return ((await res.json()) as { deliveries: { status: string; lastError?: string; lastResponseStatus?: number }[] })
      .deliveries;
  }

  it("lists, allows once and removes a workspace's hosts", async () => {
    const first = await allow("a", "Hooks.Example.Test");
    expect(first.status).toBe(200);
    expect(await first.json()).toMatchObject({ host: HOST });
    // Allowing it again changes nothing and still answers with the host.
    expect((await allow("a", HOST)).status).toBe(200);

    const listed = (await (await req("GET", "/v1/webhook-hosts", "a")).json()) as { hosts: { host: string }[] };
    expect(listed.hosts.map((h) => h.host)).toEqual([HOST]);

    expect((await req("DELETE", `/v1/webhook-hosts/${HOST}`, "a")).status).toBe(204);
    const after = (await (await req("GET", "/v1/webhook-hosts", "a")).json()) as { hosts: unknown[] };
    expect(after.hosts).toEqual([]);
  });

  it.each(["127.0.0.1", "10.0.0.5", "169.254.169.254", "metadata.attacker.test", "mixed.attacker.test", "unknown.example.test"])(
    "refuses to allow %s, which is or resolves to a refused address, or does not resolve",
    async (host) => {
      const res = await allow("a", host);
      expect(res.status).toBe(400);
      expect(((await res.json()) as { code: string }).code).toBe("INVALID_WEBHOOK_HOST");
      const listed = (await (await req("GET", "/v1/webhook-hosts", "a")).json()) as { hosts: unknown[] };
      expect(listed.hosts).toEqual([]);
    },
  );

  it("refuses a body that names no host", async () => {
    const res = await req("POST", "/v1/webhook-hosts", "a", { hostname: HOST });
    expect(res.status).toBe(400);
  });

  it("refuses a monitor whose webhook host the workspace did not allow", async () => {
    const res = await monitorIn("a", HOOK);
    expect(res.status).toBe(400);
    expect(((await res.json()) as { code: string }).code).toBe("INVALID_WEBHOOK_URL");
  });

  it("delivers a breach to a public host the workspace allowed", async () => {
    expect((await allow("a", HOST)).status).toBe(200);
    const created = await monitorIn("a", HOOK);
    expect(created.status).toBe(200);
    const monitor = (await created.json()) as { id: string };

    await breach(WS_A);
    await runMonitorAlertPass(alerts);

    expect(posted).toHaveLength(1);
    expect(posted[0]!.url).toBe(HOOK);
    expect(posted[0]!.headers["webhook-signature"]).toMatch(/^v1,/);
    expect(await deliveriesOf("a", monitor.id)).toMatchObject([{ status: "delivered", lastResponseStatus: 200 }]);
  });

  it("does not call a host that resolved to a public address when saved and resolves to a private one at delivery", async () => {
    expect((await allow("a", HOST)).status).toBe(200);
    const monitor = (await (await monitorIn("a", HOOK)).json()) as { id: string };

    dns[HOST] = ["10.0.0.5"];
    await breach(WS_A);
    await runMonitorAlertPass(alerts);

    expect(posted).toHaveLength(0);
    const [delivery] = await deliveriesOf("a", monitor.id);
    expect(delivery!.status).not.toBe("delivered");
    expect(delivery!.lastError).toMatch(/private, loopback, link-local or metadata/);
  });

  it("stops sending to a host the workspace no longer allows", async () => {
    expect((await allow("a", HOST)).status).toBe(200);
    const monitor = (await (await monitorIn("a", HOOK)).json()) as { id: string };
    expect((await req("DELETE", `/v1/webhook-hosts/${HOST}`, "a")).status).toBe(204);

    await breach(WS_A);
    await runMonitorAlertPass(alerts);

    expect(posted).toHaveLength(0);
    const [delivery] = await deliveriesOf("a", monitor.id);
    expect(delivery!.lastError).toMatch(/not allowed/);
  });

  it("never applies one workspace's hosts to another workspace's monitors", async () => {
    expect((await allow("a", HOST)).status).toBe(200);

    // B neither sees A's list nor may save a monitor to A's host.
    const listed = (await (await req("GET", "/v1/webhook-hosts", "b")).json()) as { hosts: unknown[] };
    expect(listed.hosts).toEqual([]);
    expect((await monitorIn("b", HOOK)).status).toBe(400);
    // B removing A's host removes nothing.
    expect((await req("DELETE", `/v1/webhook-hosts/${HOST}`, "b")).status).toBe(204);
    expect(((await (await req("GET", "/v1/webhook-hosts", "a")).json()) as { hosts: unknown[] }).hosts).toHaveLength(1);

    // A monitor of B that points there anyway (written past the API) is not sent at delivery.
    const evaluatorId = await evaluatorIn("b");
    await pool.query(
      `INSERT INTO monitors (workspace_id, evaluator_id, operator, label_value, webhook_url, webhook_secret, webhook_armed_at)
       VALUES ($1, $2, 'label_eq', 'sent_back', $3, $4, now() - interval '1 minute')`,
      [WS_B, evaluatorId, HOOK, `whsec_${Buffer.alloc(32, 7).toString("base64")}`],
    );
    await breach(WS_B);
    await runMonitorAlertPass(alerts);

    expect(posted).toHaveLength(0);
    const { rows } = await pool.query<{ last_error: string | null }>(
      "SELECT last_error FROM monitor_webhook_deliveries WHERE workspace_id = $1",
      [WS_B],
    );
    expect(rows).toHaveLength(1);
    expect(rows[0]!.last_error).toMatch(/not allowed/);
  });
});

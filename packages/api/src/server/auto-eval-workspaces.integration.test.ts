import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";

import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import pg from "pg";
import { tenantScopedPool, withWorkspaceScope } from "@looptrace/core/infra";

import { bootstrap } from "./index.js";
import { DEFAULT_SWEEP_INTERVAL_MS } from "./auto-eval-wiring.js";

/**
 * The automatic evaluation daemon, run through `bootstrap` as the server runs it (#84).
 *
 * The daemon works outside any request, so it has no workspace of its own: it claims the
 * due jobs of every workspace on the connection declared for tenant-spanning work (the
 * `looptrace_worker` role of migration 0033 when row security confines the owner, as
 * retention does since #8), then runs each job inside its own workspace's scope.
 *
 * The server connects as an owner that is not a superuser, so the fail-closed policies of
 * migration 0033 apply to every statement it makes. Gated by LOOPTRACE_PG_URI, which must be
 * a superuser: it creates the database and the roles.
 */
const PG_URI = process.env["LOOPTRACE_PG_URI"];
const suite = PG_URI ? describe : describe.skip;

const DATABASE = "lt_auto_eval_rls";
const OWNER = "lt_auto_eval_owner";
const WORKER = "looptrace_worker";
const PASSWORD = "auto-eval-it";
const BOOTSTRAP_TOKEN = "looptrace_auto_eval_bootstrap_admin";
const WORKSPACES = ["ws-auto-a", "ws-auto-b"] as const;
const TRACE_IDS: Record<string, string> = {
  "ws-auto-a": "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
  "ws-auto-b": "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb",
};

const ENV_KEYS = [
  "LOOPTRACE_AUTO_EVAL",
  "LOOPTRACE_WORKER_PG_URI",
  "LOOPTRACE_REQUIRE_CREDENTIAL",
  "LOOPTRACE_PLATFORM_ADMIN_BOOTSTRAP",
  "LOOPTRACE_JUDGE_BASE_URL",
  "LOOPTRACE_JUDGE_MODEL",
  "LOOPTRACE_MONITOR_ALERTS",
] as const;

function uriFor(database: string, role?: string): string {
  const parsed = new URL(PG_URI as string);
  parsed.pathname = `/${database}`;
  if (role !== undefined) {
    parsed.username = role;
    parsed.password = PASSWORD;
  }
  return parsed.toString();
}

/** An OpenAI-compatible judge that answers every call with the same verdict. */
async function startStubJudge(): Promise<{ server: Server; baseUrl: string; calls: () => number }> {
  let calls = 0;
  const server = createServer((req, res) => {
    req.resume();
    req.on("end", () => {
      if (req.method !== "POST" || req.url !== "/v1/chat/completions") {
        res.writeHead(404).end();
        return;
      }
      calls += 1;
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ choices: [{ message: { content: '{"score":1,"label":"good"}' } }] }));
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address() as AddressInfo;
  return { server, baseUrl: `http://127.0.0.1:${port}/v1`, calls: () => calls };
}

suite("automatic evaluation across workspaces (integration, #84)", () => {
  let admin: pg.Pool;
  let judge: Awaited<ReturnType<typeof startStubJudge>>;
  const logs: string[] = [];

  beforeAll(async () => {
    admin = new pg.Pool({ connectionString: PG_URI as string, max: 2 });
    for (const role of [OWNER, WORKER]) {
      const exists = await admin.query("SELECT 1 FROM pg_roles WHERE rolname = $1", [role]);
      // Another suite may have created the role with its own password: set ours either way.
      const verb = exists.rowCount === 0 ? "CREATE" : "ALTER";
      await admin.query(`${verb} ROLE ${role} LOGIN PASSWORD '${PASSWORD}' NOSUPERUSER NOBYPASSRLS`);
    }
    await admin.query(`GRANT ${OWNER} TO ${WORKER}`);
    judge = await startStubJudge();
  });

  afterEach(() => {
    for (const key of ENV_KEYS) delete process.env[key];
    logs.length = 0;
    vi.restoreAllMocks();
  });

  afterAll(async () => {
    await new Promise<void>((resolve) => judge.server.close(() => resolve()));
    await admin.end();
  });

  it("writes one verdict per workspace in one sweep, each visible only from its own workspace", async () => {
    await admin.query(`DROP DATABASE IF EXISTS ${DATABASE} WITH (FORCE)`);
    await admin.query(`CREATE DATABASE ${DATABASE} OWNER ${OWNER}`);
    const ownerUri = uriFor(DATABASE, OWNER);
    process.env["LOOPTRACE_AUTO_EVAL"] = "1";
    process.env["LOOPTRACE_WORKER_PG_URI"] = uriFor(DATABASE, WORKER);
    process.env["LOOPTRACE_REQUIRE_CREDENTIAL"] = "true";
    process.env["LOOPTRACE_PLATFORM_ADMIN_BOOTSTRAP"] = BOOTSTRAP_TOKEN;
    process.env["LOOPTRACE_JUDGE_BASE_URL"] = judge.baseUrl;
    process.env["LOOPTRACE_JUDGE_MODEL"] = "stub-judge";
    process.env["LOOPTRACE_MONITOR_ALERTS"] = "0";
    const setI = vi.spyOn(global, "setInterval");
    vi.spyOn(console, "error").mockImplementation((line: unknown) => {
      logs.push(String(line));
    });

    const { app, pool, stop, drain } = await bootstrap(ownerUri);
    const superuser = new pg.Pool({ connectionString: uriFor(DATABASE), max: 1 });
    const ownerRaw = new pg.Pool({ connectionString: ownerUri, max: 1 });
    try {
      // Each workspace gets a key, an automatic judge evaluator and one ingested trace,
      // all through the API, as a customer would.
      for (const ws of WORKSPACES) {
        const minted = await app.request("http://x/v1/admin/keys", {
          method: "POST",
          headers: { "content-type": "application/json", authorization: `Bearer ${BOOTSTRAP_TOKEN}` },
          body: JSON.stringify({
            name: `key-${ws}`,
            scopes: ["observability:read", "observability:write"],
            workspace_id: ws,
          }),
        });
        expect(minted.status, await minted.clone().text()).toBe(200);
        const auth = { authorization: `Bearer ${((await minted.json()) as { secret: string }).secret}` };

        const created = await app.request("http://x/v1/evaluators", {
          method: "POST",
          headers: { ...auth, "content-type": "application/json" },
          body: JSON.stringify({
            name: "helpful",
            kind: "llm_judge",
            config: { prompt: "Is the answer helpful?", model: "stub-judge" },
            autoEnabled: true,
          }),
        });
        expect(created.status, await created.clone().text()).toBe(200);

        const ingested = await app.request("http://x/v1/traces", {
          method: "POST",
          headers: { ...auth, "content-type": "application/json" },
          body: JSON.stringify({
            resourceSpans: [{
              scopeSpans: [{
                spans: [{
                  traceId: TRACE_IDS[ws],
                  spanId: ws === "ws-auto-a" ? "aaaaaaaaaaaaaaaa" : "bbbbbbbbbbbbbbbb",
                  name: "chat",
                  startTimeUnixNano: "1700000000000000000",
                  endTimeUnixNano: "1700000000100000000",
                  attributes: [
                    { key: "input.value", value: { stringValue: `question from ${ws}` } },
                    { key: "output.value", value: { stringValue: `answer for ${ws}` } },
                  ],
                }],
              }],
            }],
          }),
        });
        expect(ingested.status, await ingested.clone().text()).toBe(200);
      }

      // The ingest answers before its enqueue finishes (ADR D5); wait for the enqueues it left running.
      await drain();
      // The ingest hook delays a job so a trace still arriving is scored whole; make both due now.
      const due = await superuser.query("UPDATE eval_jobs SET run_after = now() - interval '1 second'");
      expect(due.rowCount).toBe(2);

      const sweep = setI.mock.calls.find(([, ms]) => ms === DEFAULT_SWEEP_INTERVAL_MS);
      expect(sweep, "bootstrap scheduled no auto-eval sweep").toBeDefined();
      (sweep?.[0] as () => void)();

      let jobs: { workspace_id: string; status: string; last_error: string | null }[] = [];
      for (let i = 0; i < 100; i += 1) {
        const failed = logs.find((line) => line.includes("auto_eval_sweep_failed"));
        if (failed !== undefined) throw new Error(`the sweep failed: ${failed}`);
        jobs = (
          await superuser.query<{ workspace_id: string; status: string; last_error: string | null }>(
            "SELECT workspace_id, status, last_error FROM eval_jobs ORDER BY workspace_id",
          )
        ).rows;
        if (jobs.every((j) => j.status !== "queued" && j.status !== "running")) break;
        await new Promise((r) => setTimeout(r, 100));
      }
      expect(jobs.map((j) => [j.workspace_id, j.status, j.last_error])).toEqual(
        WORKSPACES.map((ws) => [ws, "done", null]),
      );
      expect(judge.calls()).toBe(2);

      const verdicts = await superuser.query<{ workspace_id: string; trace_id: string; name: string }>(
        "SELECT workspace_id, trace_id, name FROM span_evaluations ORDER BY workspace_id",
      );
      expect(verdicts.rows).toEqual(
        WORKSPACES.map((ws) => ({ workspace_id: ws, trace_id: TRACE_IDS[ws], name: "helpful" })),
      );

      // Read back as the confined owner under each workspace's scope: each sees its own verdict only.
      const scoped = tenantScopedPool(ownerRaw);
      for (const ws of WORKSPACES) {
        const seen = await withWorkspaceScope(ws, () =>
          scoped.query<{ workspace_id: string }>("SELECT workspace_id FROM span_evaluations"),
        );
        expect(seen.rows.map((r) => r.workspace_id)).toEqual([ws]);
      }
    } finally {
      stop();
      await ownerRaw.end();
      await superuser.end();
      await pool.end();
    }
  });

  it("does not start, and says why, when the owner is confined and no worker connection is set", async () => {
    await admin.query(`DROP DATABASE IF EXISTS ${DATABASE} WITH (FORCE)`);
    await admin.query(`CREATE DATABASE ${DATABASE} OWNER ${OWNER}`);
    process.env["LOOPTRACE_AUTO_EVAL"] = "1";
    process.env["LOOPTRACE_MONITOR_ALERTS"] = "0";
    const setI = vi.spyOn(global, "setInterval");
    vi.spyOn(console, "error").mockImplementation((line: unknown) => {
      logs.push(String(line));
    });

    const { pool, stop } = await bootstrap(uriFor(DATABASE, OWNER));
    try {
      const messages = logs.map((line) => (JSON.parse(line) as { msg: string }).msg);
      expect(messages).not.toContain("auto_eval enabled");
      expect(messages.some((m) => m.startsWith("auto_eval is off: row security confines"))).toBe(true);
      expect(setI.mock.calls.some(([, ms]) => ms === DEFAULT_SWEEP_INTERVAL_MS)).toBe(false);
    } finally {
      stop();
      await pool.end();
    }
  });
});

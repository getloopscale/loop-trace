/**
 * A judge key named by an `llm_judge` or an LLM metric's own endpoint may be used only by the
 * workspaces the operator listed for it in `LOOPTRACE_JUDGE_KEY_<NAME>_WORKSPACES` (#104).
 *
 * Everything goes through the HTTP surface a customer uses, against a local OpenAI-compatible stub
 * that records the bearer token of every call.
 */
import { createServer, type IncomingMessage, type Server } from "node:http";
import type { AddressInfo } from "node:net";

import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import {
  EvaluatorJudges,
  EvaluatorRunJobRegistry,
  evaluatorSchema,
  type AuthVerifier,
  type EngineDeps,
  type EvaluatorRepository,
  type Principal,
} from "@looptrace/core";
import { createSpanRepository, evaluatorRepoFromPool, migrateLatest } from "@looptrace/core/infra";
import type pg from "pg";

import { createApp } from "./app.js";

const PG_URI = process.env["LOOPTRACE_PG_URI"];
const suite = PG_URI ? describe : describe.skip;

const KEY_ENV = "LOOPTRACE_JUDGE_KEY_TENANT_A";
const KEY = "tenant-a-key-not-a-real-secret";
const UNLISTED_KEY_ENV = "LOOPTRACE_JUDGE_KEY_UNLISTED";
const UNSET_KEY_ENV = "LOOPTRACE_JUDGE_KEY_NOT_SET";

const ALL = ["observability:read", "observability:write", "observability:delete"];
const principal = (workspaceId: string): Principal => ({ workspaceId, userId: "u", role: "member", scopes: ALL });
const verifier: AuthVerifier = (() => {
  const map: Record<string, Principal> = { a: principal("ws-tenant-a"), b: principal("ws-tenant-b") };
  return { resolvePrincipal: async (t) => map[t] ?? null, verify: async (t) => map[t] !== undefined };
})();

async function startStub(): Promise<{ url: string; authorizations: (string | null)[]; server: Server }> {
  const authorizations: (string | null)[] = [];
  const read = (req: IncomingMessage) =>
    new Promise<void>((resolve) => {
      req.on("data", () => undefined);
      req.on("end", () => resolve());
    });
  const server = createServer((req, res) => {
    void read(req).then(() => {
      authorizations.push(req.headers.authorization ?? null);
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ choices: [{ message: { content: JSON.stringify({ label: "pass", score: 1 }) } }] }));
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address() as AddressInfo;
  return { url: `http://127.0.0.1:${port}/v1`, authorizations, server };
}

function otlpTrace(traceId: string): string {
  return JSON.stringify({
    resourceSpans: [
      {
        scopeSpans: [
          {
            spans: [
              {
                traceId,
                spanId: `root-${traceId}`,
                name: "agent",
                startTimeUnixNano: "1765324800000000000",
                endTimeUnixNano: "1765324800001000000",
                status: { code: 1 },
                attributes: [
                  { key: "input.value", value: { stringValue: "what is the capital of France" } },
                  { key: "output.value", value: { stringValue: "Paris" } },
                ],
              },
            ],
          },
        ],
      },
    ],
  });
}

suite("judge keys bound to workspaces, for llm_judge and LLM metric endpoints (integration)", () => {
  let pool: pg.Pool;
  let app: ReturnType<typeof createApp>;
  let evaluatorRepo: EvaluatorRepository;
  let stub: Awaited<ReturnType<typeof startStub>>;

  beforeAll(async () => {
    stub = await startStub();
    const made = createSpanRepository(PG_URI as string);
    pool = made.pool;
    await migrateLatest(pool);
    evaluatorRepo = evaluatorRepoFromPool(pool);
    const judges = new EvaluatorJudges({
      policy: { allowedBaseUrls: [stub.url] },
      keyPolicy: new Map([[KEY_ENV, new Set(["ws-tenant-a"])]]),
      env: { [KEY_ENV]: KEY, [UNLISTED_KEY_ENV]: "unlisted-key-not-a-real-secret" },
    });
    const engine: EngineDeps = { evaluatorRepo, spanRepo: made.repo, judge: null, judges, backfillMax: 500 };
    app = createApp(made.repo, undefined, { verifier, requireCredential: true }, {
      repo: evaluatorRepo,
      engine,
      runJobs: new EvaluatorRunJobRegistry(),
    });
  });

  beforeEach(async () => {
    await pool.query("TRUNCATE spans, traces, sessions, evaluators, monitors, span_evaluations");
    stub.authorizations.length = 0;
  });

  afterAll(async () => {
    await pool.end();
    await new Promise((r) => stub.server.close(r));
  });

  const req = (method: string, path: string, token: string, body?: unknown) =>
    app.request(`http://x${path}`, {
      method,
      headers: { authorization: `Bearer ${token}`, ...(body !== undefined ? { "content-type": "application/json" } : {}) },
      ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
    });

  const judgeConfig = (apiKeyEnv: string) => ({ prompt: "rate", model: "m", endpoint: { baseUrl: stub.url, apiKeyEnv } });
  const metricConfig = (apiKeyEnv: string) => ({
    metric: "response_relevancy",
    model: "m",
    endpoint: { baseUrl: stub.url, apiKeyEnv },
  });

  async function ingest(token: string, traceId: string): Promise<void> {
    const r = await app.request("http://x/v1/traces", {
      method: "POST",
      headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
      body: otlpTrace(traceId),
    });
    expect(r.status).toBe(200);
  }

  async function runToEnd(id: string, traceIds: string[], token: string): Promise<{ status: string; scored: number; errorDetails?: unknown }> {
    const run = await req("POST", `/v1/evaluators/${id}/run`, token, { traceIds });
    expect(run.status).toBe(202);
    const jobId = ((await run.json()) as { id: string }).id;
    for (let i = 0; i < 200; i += 1) {
      const body = (await (await req("GET", `/v1/evaluator-run-jobs/${jobId}`, token)).json()) as {
        status: string;
        scored: number;
        errorDetails?: unknown;
      };
      if (body.status === "completed" || body.status === "failed") return body;
      await new Promise((res) => setTimeout(res, 10));
    }
    throw new Error(`run job ${jobId} never ended`);
  }

  it("refuses, on create and on update, a key the caller's workspace may not use, and a key listed for no workspace", async () => {
    const refusals: Response[] = [
      await req("POST", "/v1/evaluators", "b", { name: "steal", kind: "llm_judge", config: judgeConfig(KEY_ENV) }),
      await req("POST", "/v1/evaluators", "b", { name: "steal-metric", kind: "metric", config: metricConfig(KEY_ENV) }),
      await req("POST", "/v1/evaluators", "a", { name: "unlisted", kind: "llm_judge", config: judgeConfig(UNLISTED_KEY_ENV) }),
      await req("POST", "/v1/evaluators", "a", { name: "unset", kind: "llm_judge", config: judgeConfig(UNSET_KEY_ENV) }),
    ];
    const created = await req("POST", "/v1/evaluators", "b", { name: "rule-one", kind: "rule", config: { predicate: "" } });
    const ruleId = ((await created.json()) as { id: string }).id;
    refusals.push(await req("PUT", `/v1/evaluators/${ruleId}`, "b", { kind: "llm_judge", config: judgeConfig(KEY_ENV) }));
    refusals.push(await req("PUT", `/v1/evaluators/${ruleId}`, "b", { kind: "metric", config: metricConfig(KEY_ENV) }));

    const bodies: { code: string; message: string }[] = [];
    for (const r of refusals) {
      expect(r.status).toBe(400);
      bodies.push((await r.json()) as { code: string; message: string });
    }
    expect(bodies.map((b) => b.code)).toEqual(Array(6).fill("JUDGE_KEY_NOT_ALLOWED"));
    expect(bodies[0]!.message).toBe(`JUDGE_KEY_NOT_ALLOWED: this workspace may not use the key env ${KEY_ENV}`);
    // A set key and an unset one are refused in the same words: the answer says nothing of the env.
    expect(bodies[2]!.message.replace(UNLISTED_KEY_ENV, "X")).toBe(bodies[3]!.message.replace(UNSET_KEY_ENV, "X"));
    expect(JSON.stringify(bodies)).not.toMatch(/not set|not-a-real-secret/);
    const { rows } = await pool.query<{ kind: string }>("SELECT kind FROM evaluators ORDER BY kind");
    expect(rows).toEqual([{ kind: "rule" }]);
    expect(stub.authorizations).toEqual([]);
  });

  it("lets the listed workspace save and run a judge with its key", async () => {
    await ingest("a", "ta");
    const created = await req("POST", "/v1/evaluators", "a", { name: "own", kind: "llm_judge", config: judgeConfig(KEY_ENV) });
    expect(created.status).toBe(200);
    const id = ((await created.json()) as { id: string }).id;
    expect((await runToEnd(id, ["ta"], "a")).scored).toBe(1);
    expect(stub.authorizations).toEqual([`Bearer ${KEY}`]);
  });

  it("fails each span closed when a stored evaluator names a key its workspace may not use, and calls nothing", async () => {
    await ingest("b", "tb");
    // Stored before the allowlist took the key away from this workspace.
    const judge = await evaluatorRepo.createEvaluator(
      evaluatorSchema.parse({ name: "steal", kind: "llm_judge", config: judgeConfig(KEY_ENV) }),
      "ws-tenant-b",
    );
    const metric = await evaluatorRepo.createEvaluator(
      evaluatorSchema.parse({ name: "steal-metric", kind: "metric", config: metricConfig(KEY_ENV) }),
      "ws-tenant-b",
    );
    for (const stored of [judge, metric]) {
      const ended = await runToEnd(stored.id, ["tb"], "b");
      expect(ended.status).toBe("completed");
      expect(ended.scored).toBe(0);
      expect(JSON.stringify(ended.errorDetails)).toContain(`JUDGE_KEY_NOT_ALLOWED: this workspace may not use the key env ${KEY_ENV}`);
      expect(JSON.stringify(ended.errorDetails)).not.toContain(KEY);
    }
    expect(stub.authorizations).toEqual([]);
    expect((await pool.query("SELECT 1 FROM span_evaluations WHERE workspace_id = 'ws-tenant-b'")).rowCount).toBe(0);
  });
});

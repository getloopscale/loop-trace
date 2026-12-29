/**
 * A `decisions` evaluator asks OpenAI's Decisions API one choice question per span.
 *
 * Everything goes through the HTTP surface a customer uses: spans arrive over OTLP, the evaluator is
 * created and run through its routes against a local server that answers like `POST /v1/decisions`,
 * and the verdict is read from `span_evaluations` and calibrated through its route.
 */
import { createServer, type IncomingMessage, type Server } from "node:http";
import type { AddressInfo } from "node:net";

import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import {
  EvaluatorDecisions,
  EvaluatorRunJobRegistry,
  decisionsPromptHash,
  type AuthVerifier,
  type DecisionsConfig,
  type EngineDeps,
  type Principal,
} from "@looptrace/core";
import { calibrationRepoFromPool, createSpanRepository, evaluatorRepoFromPool, migrateLatest } from "@looptrace/core/infra";
import type pg from "pg";

import { createApp } from "./app.js";

const PG_URI = process.env["LOOPTRACE_PG_URI"];
const suite = PG_URI ? describe : describe.skip;

const KEY_ENV = "LOOPTRACE_JUDGE_KEY_OPENAI";
const KEY = "sk-integration-decisions-0123456789";

const verifier: AuthVerifier = (() => {
  const rw: Principal = {
    workspaceId: "ws-dec",
    userId: "u",
    role: "member",
    scopes: ["observability:read", "observability:write", "observability:delete"],
  };
  return { resolvePrincipal: async (t) => (t === "rw" ? rw : null), verify: async (t) => t === "rw" };
})();

interface DecisionCall {
  path: string;
  authorization: string | null;
  body: { model: string; input: string; questions: unknown[] };
}

/**
 * Answers like the Decisions API. The span output names the probability of `released`
 * (`p=<number>`), so each trace decides what the model says about it.
 */
async function startDecisionsStub(): Promise<{ url: string; calls: DecisionCall[]; server: Server }> {
  const calls: DecisionCall[] = [];
  const read = (req: IncomingMessage) =>
    new Promise<string>((resolve) => {
      let body = "";
      req.on("data", (chunk: Buffer) => (body += chunk.toString("utf8")));
      req.on("end", () => resolve(body));
    });
  const server = createServer((req, res) => {
    void read(req).then((raw) => {
      const body = JSON.parse(raw) as DecisionCall["body"];
      calls.push({ path: req.url ?? "", authorization: req.headers.authorization ?? null, body });
      const p = Number(/p=([0-9.]+)/.exec(body.input)?.[1] ?? "0");
      res.writeHead(200, { "content-type": "application/json" });
      res.end(
        JSON.stringify({
          answers: [
            {
              type: "choice",
              name: "label",
              choice: p >= 0.5 ? "released" : "sent_back",
              probabilities: [
                { value: "released", probability: p },
                { value: "sent_back", probability: Number((1 - p).toFixed(6)) },
              ],
              confidence: 0.8,
            },
          ],
          model: "gpt-6-luna",
          usage: { input_tokens: 1000, output_tokens: 0 },
        }),
      );
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address() as AddressInfo;
  return { url: `http://127.0.0.1:${port}/v1`, calls, server };
}

const START_NS = BigInt(Date.parse("2026-12-10T00:00:00.000Z")) * 1_000_000n;

function otlpTrace(traceId: string, released: number, outcome: string): string {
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
                startTimeUnixNano: START_NS.toString(),
                endTimeUnixNano: (START_NS + 1_000_000n).toString(),
                status: { code: 1 },
                attributes: [
                  { key: "input.value", value: { stringValue: "fix the flaky test" } },
                  { key: "output.value", value: { stringValue: `patched, p=${released}` } },
                  { key: "eval.outcome.label", value: { stringValue: outcome } },
                ],
              },
            ],
          },
        ],
      },
    ],
  });
}

const CONFIG = {
  instructions: "Will this pass be released without rework?",
  choices: [
    { value: "released", description: "Shipped as it is" },
    { value: "sent_back", description: "Needed rework" },
  ],
  passChoice: "released",
  abstainBand: { min: 0.45, max: 0.55 },
  apiKeyEnv: KEY_ENV,
};

suite("decisions evaluator (integration)", () => {
  let pool: pg.Pool;
  let app: ReturnType<typeof createApp>;
  let appWithout: ReturnType<typeof createApp>;
  let stub: Awaited<ReturnType<typeof startDecisionsStub>>;

  beforeAll(async () => {
    stub = await startDecisionsStub();
    const made = createSpanRepository(PG_URI as string);
    pool = made.pool;
    await migrateLatest(pool);
    const evaluatorRepo = evaluatorRepoFromPool(pool);
    const decisions = new EvaluatorDecisions({ baseUrl: stub.url, env: { [KEY_ENV]: KEY } });
    const engine: EngineDeps = { evaluatorRepo, spanRepo: made.repo, judge: null, decisions, backfillMax: 500 };
    const evaluators = { repo: evaluatorRepo, engine, runJobs: new EvaluatorRunJobRegistry(), calibrations: calibrationRepoFromPool(pool) };
    app = createApp(made.repo, undefined, { verifier, requireCredential: true }, evaluators);
    const { decisions: _off, ...engineWithout } = engine;
    appWithout = createApp(made.repo, undefined, { verifier, requireCredential: true }, { ...evaluators, engine: engineWithout });
  });

  beforeEach(async () => {
    await pool.query("TRUNCATE spans, traces, sessions, evaluators, monitors, span_evaluations, annotations, evaluator_calibrations");
    stub.calls.length = 0;
  });

  afterAll(async () => {
    await pool.end();
    await new Promise((r) => stub.server.close(r));
  });

  const req = (target: ReturnType<typeof createApp>, method: string, path: string, body?: unknown) =>
    target.request(`http://x${path}`, {
      method,
      headers: { authorization: "Bearer rw", ...(body !== undefined ? { "content-type": "application/json" } : {}) },
      ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
    });

  async function runToEnd(evaluatorId: string, traceIds: string[]): Promise<{ status: string }> {
    const run = await req(app, "POST", `/v1/evaluators/${evaluatorId}/run`, { traceIds });
    expect(run.status).toBe(202);
    const jobId = ((await run.json()) as { id: string }).id;
    for (let i = 0; i < 200; i += 1) {
      const body = (await (await req(app, "GET", `/v1/evaluator-run-jobs/${jobId}`)).json()) as { status: string };
      if (body.status === "completed" || body.status === "failed") return body;
      await new Promise((res) => setTimeout(res, 10));
    }
    throw new Error(`run job ${jobId} never ended`);
  }

  it("writes the chosen label, the passing probability, the cost and the question hash, and never returns the key", async () => {
    for (const [id, p, outcome] of [
      ["ta", 0.9, "released"],
      ["tb", 0.2, "sent_back"],
      ["tc", 0.5, "released"],
    ] as const) {
      const r = await app.request("http://x/v1/traces", {
        method: "POST",
        headers: { authorization: "Bearer rw", "content-type": "application/json" },
        body: otlpTrace(id, p, outcome),
      });
      expect(r.status).toBe(200);
    }
    const created = await req(app, "POST", "/v1/evaluators", { name: "luna", kind: "decisions", config: CONFIG });
    expect(created.status).toBe(200);
    const record = (await created.json()) as { id: string; kind: string; config: DecisionsConfig };
    expect(record.kind).toBe("decisions");
    expect(record.config).toMatchObject({ model: "gpt-6-luna", inputFields: ["input", "output"], apiKeyEnv: KEY_ENV });

    expect((await runToEnd(record.id, ["ta", "tb", "tc"])).status).toBe("completed");
    expect(stub.calls).toHaveLength(3);
    expect(new Set(stub.calls.map((c) => `${c.path} ${c.authorization} ${c.body.model}`))).toEqual(
      new Set([`/v1/decisions Bearer ${KEY} gpt-6-luna`]),
    );

    const { rows } = await pool.query<{ trace_id: string; label: string; score: number | null; cost_usd: number | null; prompt_hash: string }>(
      "SELECT trace_id, label, score, cost_usd, prompt_hash FROM span_evaluations WHERE workspace_id = 'ws-dec' AND name = 'luna' ORDER BY trace_id",
    );
    const hash = decisionsPromptHash(record.config);
    expect(rows.map((r) => ({ ...r, cost_usd: r.cost_usd === null ? null : Number(r.cost_usd.toFixed(12)) }))).toEqual([
      { trace_id: "ta", label: "released", score: 0.9, cost_usd: 0.0001, prompt_hash: hash },
      { trace_id: "tb", label: "sent_back", score: 0.2, cost_usd: 0.0001, prompt_hash: hash },
      { trace_id: "tc", label: "abstain", score: null, cost_usd: 0.0001, prompt_hash: hash },
    ]);

    const calibration = await req(app, "POST", `/v1/evaluators/${record.id}/calibrations`, {
      from: "2026-12-01T00:00:00.000Z",
      to: "2026-12-31T00:00:00.000Z",
      groundTruth: { source: "span_evaluation", name: "outcome" },
      mapping: { pass: ["released"], fail: ["sent_back"] },
    });
    expect(calibration.status).toBe(200);
    const figures = (await calibration.json()) as { judgeModel: string; promptHash: string; n: number; abstained: number; agreement: number };
    expect(figures).toMatchObject({ judgeModel: "gpt-6-luna", promptHash: hash, n: 2, abstained: 1, agreement: 1 });

    const listed = await (await req(app, "GET", "/v1/evaluators")).text();
    expect(listed).toContain(KEY_ENV);
    expect(listed).not.toContain(KEY);
  });

  it("refuses a decisions evaluator on a server with no Decisions API, and a key in its config", async () => {
    const off = await req(appWithout, "POST", "/v1/evaluators", { name: "luna", kind: "decisions", config: CONFIG });
    expect(off.status).toBe(400);
    expect(((await off.json()) as { code: string }).code).toBe("DECISIONS_NOT_ENABLED");

    const withKey = await req(app, "POST", "/v1/evaluators", { name: "luna", kind: "decisions", config: { ...CONFIG, apiKey: KEY } });
    expect(withKey.status).toBe(400);
    expect(await withKey.text()).not.toContain(KEY);
  });
});

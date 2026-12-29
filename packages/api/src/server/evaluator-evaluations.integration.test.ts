/**
 * `GET /v1/evaluators/:id/evaluations` lists the verdicts an evaluator recorded (#105).
 *
 * The verdicts come from the path a customer's judge takes: spans arrive over OTLP, auto-eval
 * queues them, one sweep of the daemon's own closures runs a `decisions` evaluator against a local
 * server that answers like OpenAI's `POST /v1/decisions`, and the route reads what it wrote.
 */
import { createServer, type IncomingMessage, type Server } from "node:http";
import type { AddressInfo } from "node:net";

import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import {
  EvaluatorDecisions,
  EvaluatorRunJobRegistry,
  decisionsPromptHash,
  parseDecisionsKeyPolicy,
  type AuthVerifier,
  type DecisionsConfig,
  type EngineDeps,
  type Principal,
} from "@looptrace/core";
import {
  calibrationRepoFromPool,
  createSpanRepository,
  evaluationRepoFromPool,
  evaluatorRepoFromPool,
  migrateLatest,
} from "@looptrace/core/infra";
import type pg from "pg";

import { createApp } from "./app.js";
import { buildAutoEvalSweepDeps, makeEnqueueAutoEval } from "./auto-eval-wiring.js";
import { sweepOnce } from "./auto-eval-scheduler.js";

const PG_URI = process.env["LOOPTRACE_PG_URI"];
const suite = PG_URI ? describe : describe.skip;

const KEY_ENV = "LOOPTRACE_JUDGE_KEY_OPENAI";
const KEY = "not-a-real-openai-key";
const SERVER_ENV = { [KEY_ENV]: KEY, [`${KEY_ENV}_WORKSPACES`]: "ws-list" };

const verifier: AuthVerifier = (() => {
  const scopes = ["observability:read", "observability:write", "observability:delete"];
  const map: Record<string, Principal> = {
    rw: { workspaceId: "ws-list", userId: "u", role: "member", scopes },
    other: { workspaceId: "ws-other", userId: "u", role: "member", scopes },
  };
  return { resolvePrincipal: async (t) => map[t] ?? null, verify: async (t) => map[t] !== undefined };
})();

/** Answers like the Decisions API: the span output names the probability of `pass` (`p=<number>`). */
async function startDecisionsStub(): Promise<{ url: string; server: Server }> {
  const read = (req: IncomingMessage) =>
    new Promise<string>((resolve) => {
      let body = "";
      req.on("data", (chunk: Buffer) => (body += chunk.toString("utf8")));
      req.on("end", () => resolve(body));
    });
  const server = createServer((req, res) => {
    void read(req).then((raw) => {
      const body = JSON.parse(raw) as { input: string };
      const p = Number(/p=([0-9.]+)/.exec(body.input)?.[1] ?? "0");
      res.writeHead(200, { "content-type": "application/json" });
      res.end(
        JSON.stringify({
          answers: [
            {
              type: "choice",
              name: "label",
              choice: p >= 0.5 ? "pass" : "fail",
              probabilities: [
                { value: "pass", probability: p },
                { value: "fail", probability: Number((1 - p).toFixed(6)) },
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
  return { url: `http://127.0.0.1:${port}/v1`, server };
}

const START_NS = BigInt(Date.parse("2026-12-10T00:00:00.000Z")) * 1_000_000n;

function otlpTrace(traceId: string, pass: number): string {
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
                  { key: "output.value", value: { stringValue: `patched, p=${pass}` } },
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
  instructions: "Did this pass do what the issue asked?",
  choices: [
    { value: "pass", description: "It did" },
    { value: "fail", description: "It did not" },
  ],
  passChoices: ["pass"],
  abstainBand: { min: 0.45, max: 0.55 },
  apiKeyEnv: KEY_ENV,
};

interface ListedEvaluation {
  traceId: string;
  spanId: string;
  label: string | null;
  score: number | null;
  explanation: string | null;
  judgeModel: string | null;
  promptHash: string | null;
  costUsd: number | null;
  evaluatedAt: string;
}

interface EvaluationsPage {
  evaluations: ListedEvaluation[];
  nextCursor: string | null;
}

suite("evaluator evaluations list (integration, #105)", () => {
  let pool: pg.Pool;
  let evaluatorRepo: ReturnType<typeof evaluatorRepoFromPool>;
  let engine: EngineDeps;
  let app: ReturnType<typeof createApp>;
  let stub: Awaited<ReturnType<typeof startDecisionsStub>>;
  const enqueued: Promise<void>[] = [];

  beforeAll(async () => {
    stub = await startDecisionsStub();
    const made = createSpanRepository(PG_URI as string);
    pool = made.pool;
    await migrateLatest(pool);
    evaluatorRepo = evaluatorRepoFromPool(pool);
    const decisions = new EvaluatorDecisions({ baseUrl: stub.url, keyPolicy: parseDecisionsKeyPolicy(SERVER_ENV), env: SERVER_ENV });
    engine = { evaluatorRepo, spanRepo: made.repo, judge: null, decisions, backfillMax: 500 };
    const evaluators = {
      repo: evaluatorRepo,
      engine,
      runJobs: new EvaluatorRunJobRegistry(),
      calibrations: calibrationRepoFromPool(pool),
      evaluations: evaluationRepoFromPool(pool),
    };
    const enqueue = makeEnqueueAutoEval(pool, (ws) => evaluatorRepo.listEvaluators(ws), { delayMs: 0 });
    const ingest = {
      enqueueAutoEval: (spans: Parameters<typeof enqueue>[0], ws: string) => {
        const done = enqueue(spans, ws);
        enqueued.push(done);
        return done;
      },
    };
    app = createApp(made.repo, undefined, { verifier, requireCredential: true }, evaluators, undefined, undefined, undefined, ingest);
  });

  beforeEach(async () => {
    await pool.query("TRUNCATE spans, traces, sessions, eval_jobs, evaluators, span_evaluations");
    enqueued.length = 0;
  });

  afterAll(async () => {
    await pool.end();
    await new Promise((r) => stub.server.close(r));
  });

  const get = (path: string, token = "rw") =>
    app.request(`http://x${path}`, { headers: { authorization: `Bearer ${token}` } });

  /** An auto-eval evaluator that judged ta and tb `fail` and tc `abstain`, through ingest and one sweep. */
  async function judgedThreeTraces(): Promise<{ id: string; config: DecisionsConfig }> {
    const created = await app.request("http://x/v1/evaluators", {
      method: "POST",
      headers: { authorization: "Bearer rw", "content-type": "application/json" },
      body: JSON.stringify({ name: "luna", kind: "decisions", config: CONFIG, autoEnabled: true, sampling: 1 }),
    });
    expect(created.status).toBe(200);
    const record = (await created.json()) as { id: string; config: DecisionsConfig };
    for (const [id, p] of [
      ["ta", 0.2],
      ["tb", 0.1],
      ["tc", 0.5],
    ] as const) {
      const r = await app.request("http://x/v1/traces", {
        method: "POST",
        headers: { authorization: "Bearer rw", "content-type": "application/json" },
        body: otlpTrace(id, p),
      });
      expect(r.status).toBe(200);
    }
    await Promise.all(enqueued);
    await sweepOnce(
      buildAutoEvalSweepDeps(pool, engine, (id, ws) => evaluatorRepo.getEvaluator(id, ws), {
        staleClaimMs: 120_000,
        workerId: "test-worker",
      }),
    );
    const { rows } = await pool.query<{ n: number }>(
      "SELECT count(*)::int n FROM span_evaluations WHERE workspace_id = 'ws-list' AND name = 'luna'",
    );
    expect(rows[0]!.n).toBe(3);
    return record;
  }

  const period = () => {
    const now = Date.now();
    return `from=${new Date(now - 60 * 60_000).toISOString()}&to=${new Date(now + 60_000).toISOString()}`;
  };

  it("returns exactly the evaluations with the label asked for, with what the judge recorded", async () => {
    const ev = await judgedThreeTraces();
    const res = await get(`/v1/evaluators/${ev.id}/evaluations?${period()}&label=fail`);
    expect(res.status).toBe(200);
    const page = (await res.json()) as EvaluationsPage;
    expect(page.nextCursor).toBeNull();
    expect(page.evaluations.map((e) => e.traceId).sort()).toEqual(["ta", "tb"]);
    const hash = decisionsPromptHash(ev.config);
    for (const e of page.evaluations) {
      expect(e).toMatchObject({ spanId: `root-${e.traceId}`, label: "fail", judgeModel: "gpt-6-luna", promptHash: hash });
      expect(e.score).toBe(e.traceId === "ta" ? 0.2 : 0.1);
      expect(e.explanation).toContain("pass");
      expect(Number(e.costUsd!.toFixed(12))).toBe(0.0001);
      expect(Number.isNaN(Date.parse(e.evaluatedAt))).toBe(false);
    }

    const everything = (await (await get(`/v1/evaluators/${ev.id}/evaluations?${period()}`)).json()) as EvaluationsPage;
    expect(everything.evaluations.map((e) => [e.traceId, e.label]).sort()).toEqual([
      ["ta", "fail"],
      ["tb", "fail"],
      ["tc", "abstain"],
    ]);

    const before = (await (
      await get(`/v1/evaluators/${ev.id}/evaluations?from=2026-01-01T00:00:00.000Z&to=2026-01-02T00:00:00.000Z`)
    ).json()) as EvaluationsPage;
    expect(before.evaluations).toEqual([]);
  });

  it("pages one evaluation at a time with a limit of one, and ends with no cursor", async () => {
    const ev = await judgedThreeTraces();
    const seen: string[] = [];
    let cursor: string | null = null;
    for (let page = 0; page < 3; page += 1) {
      const query: string = `${period()}&label=fail&limit=1${cursor !== null ? `&cursor=${encodeURIComponent(cursor)}` : ""}`;
      const res = await get(`/v1/evaluators/${ev.id}/evaluations?${query}`);
      expect(res.status).toBe(200);
      const body = (await res.json()) as EvaluationsPage;
      if (body.evaluations.length === 0) {
        expect(body.nextCursor).toBeNull();
        break;
      }
      expect(body.evaluations).toHaveLength(1);
      seen.push(body.evaluations[0]!.traceId);
      cursor = body.nextCursor;
      if (cursor === null) break;
    }
    expect(seen.sort()).toEqual(["ta", "tb"]);
    expect(cursor).toBeNull();
  });

  it("answers 404 to another workspace asking for the evaluator, the same as for one that does not exist", async () => {
    const ev = await judgedThreeTraces();
    const other = await get(`/v1/evaluators/${ev.id}/evaluations?${period()}`, "other");
    const missing = await get(`/v1/evaluators/00000000-0000-4000-8000-000000000000/evaluations?${period()}`, "other");
    expect(other.status).toBe(404);
    expect(missing.status).toBe(404);
    const otherBody = await other.text();
    expect(otherBody).toBe(await missing.text());
    expect(otherBody).not.toContain("ta");
  });

  it("refuses a request without its period, a period that ends before it starts, and a cursor it did not issue", async () => {
    const ev = await judgedThreeTraces();
    const refused = [
      await get(`/v1/evaluators/${ev.id}/evaluations`),
      await get(`/v1/evaluators/${ev.id}/evaluations?from=2026-12-02T00:00:00.000Z`),
      await get(`/v1/evaluators/${ev.id}/evaluations?from=2026-12-02T00:00:00.000Z&to=2026-12-01T00:00:00.000Z`),
      await get(`/v1/evaluators/${ev.id}/evaluations?${period()}&cursor=not-a-cursor`),
      await get(`/v1/evaluators/${ev.id}/evaluations?${period()}&limit=0`),
    ];
    for (const r of refused) {
      expect(r.status).toBe(400);
      expect(((await r.json()) as { code: string }).code).toBe("INVALID_QUERY");
    }
  });

  it("never returns the judge's key", async () => {
    const ev = await judgedThreeTraces();
    const body = await (await get(`/v1/evaluators/${ev.id}/evaluations?${period()}`)).text();
    expect(body).not.toContain(KEY);
  });
});

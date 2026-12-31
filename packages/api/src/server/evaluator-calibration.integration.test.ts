/**
 * A judge may abstain, is calibrated against ground truth labels, and names its own endpoint (#74).
 *
 * Everything goes through the HTTP surface a customer uses: spans arrive over OTLP, the judge runs
 * through `POST /v1/evaluators/:id/run` against local OpenAI-compatible stub servers, annotations
 * are written through their route, and the calibration is read back from its own.
 */
import { createServer, type IncomingMessage, type Server } from "node:http";
import type { AddressInfo } from "node:net";

import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import {
  EvaluatorJudges,
  EvaluatorRunJobRegistry,
  type AuthVerifier,
  type EngineDeps,
  type Principal,
} from "@looptrace/core";
import {
  calibrationRepoFromPool,
  createSpanRepository,
  evaluatorRepoFromPool,
  migrateLatest,
} from "@looptrace/core/infra";
import type pg from "pg";

import { createApp } from "./app.js";

const PG_URI = process.env["LOOPTRACE_PG_URI"];
const suite = PG_URI ? describe : describe.skip;

const principal = (scopes: string[], workspaceId: string): Principal => ({
  workspaceId,
  userId: "u",
  role: "member",
  scopes,
});
const ALL = ["observability:read", "observability:write", "observability:delete"];
const verifier: AuthVerifier = (() => {
  const map: Record<string, Principal> = {
    ro: principal(["observability:read"], "ws-cal"),
    rw: principal(ALL, "ws-cal"),
    other: principal(ALL, "ws-cal-other"),
  };
  return { resolvePrincipal: async (t) => map[t] ?? null, verify: async (t) => map[t] !== undefined };
})();

interface StubCall {
  model: string;
  authorization: string | null;
  user: string;
}

/**
 * An OpenAI-compatible chat server. It answers the verdict the span output names
 * (`verdict=<label>`), so each trace decides what the judge says about it.
 */
async function startStub(): Promise<{ url: string; calls: StubCall[]; server: Server }> {
  const calls: StubCall[] = [];
  const read = (req: IncomingMessage) =>
    new Promise<string>((resolve) => {
      let body = "";
      req.on("data", (chunk: Buffer) => (body += chunk.toString("utf8")));
      req.on("end", () => resolve(body));
    });
  const server = createServer((req, res) => {
    void read(req).then((raw) => {
      const body = JSON.parse(raw) as { model: string; messages: { role: string; content: string }[] };
      const user = body.messages.find((m) => m.role === "user")?.content ?? "";
      calls.push({ model: body.model, authorization: req.headers.authorization ?? null, user });
      const label = /verdict=(\w+)/.exec(user)?.[1] ?? "fail";
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ choices: [{ message: { content: JSON.stringify({ label }) } }] }));
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address() as AddressInfo;
  return { url: `http://127.0.0.1:${port}/v1`, calls, server };
}

/** 2026-12-10T00:00:00Z, the middle of the calibration period, in OTLP nanoseconds. */
const IN_PERIOD_NS = BigInt(Date.parse("2026-12-10T00:00:00.000Z")) * 1_000_000n;
const BEFORE_PERIOD_NS = BigInt(Date.parse("2026-11-01T00:00:00.000Z")) * 1_000_000n;

/** An outcome the customer reports later, on a span of its own under the root, `afterNs` after the root. */
interface LaterOutcome {
  label: string;
  afterNs: bigint;
}

function outcomeSpan(traceId: string, start: bigint, outcome: LaterOutcome, i: number) {
  const at = start + outcome.afterNs;
  return {
    traceId,
    spanId: `outcome-${i}-${traceId}`,
    parentSpanId: `root-${traceId}`,
    name: "outcome",
    startTimeUnixNano: at.toString(),
    endTimeUnixNano: (at + 1_000n).toString(),
    status: { code: 1 },
    attributes: [{ key: "eval.outcome.label", value: { stringValue: outcome.label } }],
  };
}

function otlpTrace(
  traceId: string,
  opts: { verdict: string; outcome?: string; startNs?: bigint; laterOutcomes?: LaterOutcome[] },
): string {
  const start = opts.startNs ?? IN_PERIOD_NS;
  const attributes = [
    { key: "input.value", value: { stringValue: "the user asked" } },
    { key: "output.value", value: { stringValue: `answer, verdict=${opts.verdict}` } },
    ...(opts.outcome !== undefined ? [{ key: "eval.outcome.label", value: { stringValue: opts.outcome } }] : []),
  ];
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
                startTimeUnixNano: start.toString(),
                endTimeUnixNano: (start + 1_000_000n).toString(),
                status: { code: 1 },
                attributes,
              },
              ...(opts.laterOutcomes ?? []).map((o, i) => outcomeSpan(traceId, start, o, i)),
            ],
          },
        ],
      },
    ],
  });
}

suite("judge abstention, calibration and per-evaluator endpoints (integration)", () => {
  let pool: pg.Pool;
  let app: ReturnType<typeof createApp>;
  let stubA: Awaited<ReturnType<typeof startStub>>;
  let stubB: Awaited<ReturnType<typeof startStub>>;

  beforeAll(async () => {
    stubA = await startStub();
    stubB = await startStub();
    const made = createSpanRepository(PG_URI as string);
    pool = made.pool;
    await migrateLatest(pool);
    const evaluatorRepo = evaluatorRepoFromPool(pool);
    const judges = new EvaluatorJudges({
      policy: { allowedBaseUrls: [stubA.url, stubB.url] },
      keyPolicy: new Map([
        ["LOOPTRACE_JUDGE_KEY_A", new Set(["ws-cal"])],
        ["LOOPTRACE_JUDGE_KEY_B", new Set(["ws-cal"])],
      ]),
      env: { LOOPTRACE_JUDGE_KEY_A: "key-a-secret", LOOPTRACE_JUDGE_KEY_B: "key-b-secret" },
    });
    const engine: EngineDeps = { evaluatorRepo, spanRepo: made.repo, judge: null, judges, backfillMax: 500 };
    app = createApp(made.repo, undefined, { verifier, requireCredential: true }, {
      repo: evaluatorRepo,
      engine,
      runJobs: new EvaluatorRunJobRegistry(),
      calibrations: calibrationRepoFromPool(pool),
    });
  });

  beforeEach(async () => {
    await pool.query(
      "TRUNCATE spans, traces, sessions, evaluators, monitors, span_evaluations, annotations, labeling_queue_items, evaluator_calibrations, datasets, dataset_items",
    );
    stubA.calls.length = 0;
    stubB.calls.length = 0;
  });

  afterAll(async () => {
    await pool.end();
    await new Promise((r) => stubA.server.close(r));
    await new Promise((r) => stubB.server.close(r));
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

  async function ingest(traceId: string, opts: Parameters<typeof otlpTrace>[1]): Promise<void> {
    const r = await app.request("http://x/v1/traces", {
      method: "POST",
      headers: { authorization: "Bearer rw", "content-type": "application/json" },
      body: otlpTrace(traceId, opts),
    });
    expect(r.status).toBe(200);
  }

  async function createJudge(name: string, stubUrl: string, model: string, keyEnv: string): Promise<string> {
    const r = await req("POST", "/v1/evaluators", "rw", {
      name,
      kind: "llm_judge",
      config: { prompt: `judge ${name}`, model, endpoint: { baseUrl: stubUrl, apiKeyEnv: keyEnv } },
    });
    expect(r.status).toBe(200);
    return ((await r.json()) as { id: string }).id;
  }

  async function runToEnd(evaluatorId: string, traceIds: string[]): Promise<{ status: string; scored: number; errors?: unknown }> {
    const run = await req("POST", `/v1/evaluators/${evaluatorId}/run`, "rw", { traceIds });
    expect(run.status).toBe(202);
    const jobId = ((await run.json()) as { id: string }).id;
    for (let i = 0; i < 200; i += 1) {
      const body = (await (await req("GET", `/v1/evaluator-run-jobs/${jobId}`, "rw")).json()) as {
        status: string;
        scored: number;
      };
      if (body.status === "completed" || body.status === "failed") return body;
      await new Promise((res) => setTimeout(res, 10));
    }
    throw new Error(`run job ${jobId} never ended`);
  }

  it("calls each evaluator's own endpoint with its own model and key, and never returns the key", async () => {
    // Lowercase ids: OTLP ingest lowercases every string id.
    await ingest("ta", { verdict: "pass" });
    await ingest("tb", { verdict: "fail" });
    const a = await createJudge("judge-a", stubA.url, "model-a", "LOOPTRACE_JUDGE_KEY_A");
    const b = await createJudge("judge-b", stubB.url, "model-b", "LOOPTRACE_JUDGE_KEY_B");

    expect((await runToEnd(a, ["ta", "tb"])).status).toBe("completed");
    expect((await runToEnd(b, ["ta", "tb"])).status).toBe("completed");

    expect(stubA.calls).toHaveLength(2);
    expect(stubB.calls).toHaveLength(2);
    expect(new Set(stubA.calls.map((c) => `${c.model} ${c.authorization}`))).toEqual(new Set(["model-a Bearer key-a-secret"]));
    expect(new Set(stubB.calls.map((c) => `${c.model} ${c.authorization}`))).toEqual(new Set(["model-b Bearer key-b-secret"]));

    const { rows } = await pool.query<{ name: string; trace_id: string; label: string }>(
      "SELECT name, trace_id, label FROM span_evaluations WHERE workspace_id = 'ws-cal' ORDER BY name, trace_id",
    );
    expect(rows).toEqual([
      { name: "judge-a", trace_id: "ta", label: "pass" },
      { name: "judge-a", trace_id: "tb", label: "fail" },
      { name: "judge-b", trace_id: "ta", label: "pass" },
      { name: "judge-b", trace_id: "tb", label: "fail" },
    ]);

    const listed = await (await req("GET", "/v1/evaluators", "rw")).text();
    expect(listed).toContain("LOOPTRACE_JUDGE_KEY_A");
    expect(listed).not.toContain("key-a-secret");
    expect(listed).not.toContain("key-b-secret");
  });

  it("refuses to save an endpoint outside the allowlist, or a key env outside the judge key namespace", async () => {
    const outside = await req("POST", "/v1/evaluators", "rw", {
      name: "elsewhere",
      kind: "llm_judge",
      config: { prompt: "p", model: "m", endpoint: { baseUrl: "https://judge.example.invalid/v1" } },
    });
    expect(outside.status).toBe(400);
    expect(((await outside.json()) as { code: string }).code).toBe("JUDGE_ENDPOINT_NOT_ALLOWED");

    const secret = await req("POST", "/v1/evaluators", "rw", {
      name: "leaky",
      kind: "llm_judge",
      config: { prompt: "p", model: "m", endpoint: { baseUrl: stubA.url, apiKeyEnv: "LOOPTRACE_PG_URI" } },
    });
    expect(secret.status).toBe(400);
    expect(stubA.calls).toEqual([]);
  });

  it("stores an abstention and leaves it out of the evaluator's pass rate", async () => {
    await ingest("t1", { verdict: "pass" });
    await ingest("t2", { verdict: "fail" });
    await ingest("t3", { verdict: "abstain" });
    const id = await createJudge("helpful", stubA.url, "model-a", "LOOPTRACE_JUDGE_KEY_A");
    expect((await runToEnd(id, ["t1", "t2", "t3"])).scored).toBe(3);

    const { rows } = await pool.query<{ label: string; score: number | null }>(
      "SELECT label, score FROM span_evaluations WHERE workspace_id = 'ws-cal' AND trace_id = 't3'",
    );
    expect(rows).toEqual([{ label: "abstain", score: null }]);

    const metrics = (await (await req("GET", "/v1/metrics/evaluators?range=30d", "rw")).json()) as {
      evaluators: { name: string; count: number; abstained?: number; passRate?: number }[];
    };
    // The traces start in 2026-12 but the evaluator summary windows on the trace's last update, now.
    const helpful = metrics.evaluators.find((e) => e.name === "helpful");
    expect(helpful).toMatchObject({ count: 3, abstained: 1, passRate: 0.5 });
  });

  it("calibrates the judge against annotations over 10 traces with the agreement and kappa computed by hand", async () => {
    // judge / human: 4 pass-pass, 1 pass-fail, 1 fail-pass, 4 fail-fail, then 2 abstentions.
    // By hand: agreement 8/10 = 0.8; both say pass 5 times in 10, pe = 0.5; kappa = 0.3/0.5 = 0.6;
    // se = sqrt(0.064) (see calibration.test.ts); true positive rate 4/5; false pass rate 1/5;
    // abstention rate 2/12.
    const cases: { verdict: string; human: string }[] = [
      ...Array.from({ length: 4 }, () => ({ verdict: "pass", human: "up" })),
      { verdict: "pass", human: "down" },
      { verdict: "fail", human: "up" },
      ...Array.from({ length: 4 }, () => ({ verdict: "fail", human: "down" })),
      { verdict: "abstain", human: "up" },
      { verdict: "abstain", human: "down" },
    ];
    const traceIds = cases.map((_, i) => `c${i}`);
    for (const [i, c] of cases.entries()) await ingest(traceIds[i]!, { verdict: c.verdict });
    // Out of the period: judged and labelled, and left out.
    await ingest("old", { verdict: "pass", startNs: BEFORE_PERIOD_NS });
    const id = await createJudge("helpful", stubA.url, "model-a", "LOOPTRACE_JUDGE_KEY_A");
    expect((await runToEnd(id, [...traceIds, "old"])).scored).toBe(13);
    for (const [i, c] of cases.entries()) {
      const a = await req("POST", `/v1/traces/${traceIds[i]}/annotations`, "rw", { name: "feedback", label: c.human });
      expect(a.status).toBe(200);
    }
    await req("POST", "/v1/traces/old/annotations", "rw", { name: "feedback", label: "down" });

    const body = {
      from: "2026-12-01T00:00:00.000Z",
      to: "2026-12-31T00:00:00.000Z",
      groundTruth: { source: "annotation", name: "feedback" },
      mapping: { pass: ["up"], fail: ["down"] },
    };
    expect((await req("POST", `/v1/evaluators/${id}/calibrations`, "ro", body)).status).toBe(403);
    expect((await req("POST", `/v1/evaluators/${id}/calibrations`, "other", body)).status).toBe(404);

    const created = await req("POST", `/v1/evaluators/${id}/calibrations`, "rw", body);
    expect(created.status).toBe(200);
    const run = (await created.json()) as Record<string, unknown> & {
      confusion: Record<string, number>;
      agreement: number;
      kappa: number;
      kappaStandardError: number;
      truePositiveRate: number;
      falsePassRate: number;
      abstentionRate: number;
      promptHash: string;
    };
    expect(run).toMatchObject({
      evaluatorId: id,
      evaluatorName: "helpful",
      n: 10,
      abstained: 2,
      confusion: { truePass: 4, falsePass: 1, falseFail: 1, trueFail: 4 },
      judgeModel: "model-a",
      groundTruth: { source: "annotation", name: "feedback", annotatorKind: "HUMAN" },
      judgeLabels: { pass: ["pass"], fail: ["fail"] },
      excluded: { noGroundTruth: 0, ambiguous: 0, unmappedJudge: 0, unmappedGroundTruth: 0 },
      truncated: false,
    });
    expect(run.agreement).toBeCloseTo(0.8, 12);
    expect(run.kappa).toBeCloseTo(0.6, 12);
    expect(run.kappaStandardError).toBeCloseTo(Math.sqrt(0.064), 12);
    expect(run.truePositiveRate).toBeCloseTo(0.8, 12);
    expect(run.falsePassRate).toBeCloseTo(0.2, 12);
    expect(run.abstentionRate).toBeCloseTo(2 / 12, 12);
    expect(run.promptHash).toMatch(/^sha256:[0-9a-f]{64}$/);

    const listed = await req("GET", `/v1/evaluators/${id}/calibrations`, "ro");
    expect(listed.status).toBe(200);
    expect(((await listed.json()) as { calibrations: unknown[] }).calibrations).toEqual([run]);
    expect((await req("GET", `/v1/evaluators/${id}/calibrations`, "other")).status).toBe(404);
  });

  it("calibrates against an outcome label the customer sends on its spans", async () => {
    // judge pass on two traces the customer marked success and failure, fail on one marked failure.
    await ingest("o1", { verdict: "pass", outcome: "success" });
    await ingest("o2", { verdict: "pass", outcome: "failure" });
    await ingest("o3", { verdict: "fail", outcome: "failure" });
    const id = await createJudge("helpful", stubA.url, "model-a", "LOOPTRACE_JUDGE_KEY_A");
    await runToEnd(id, ["o1", "o2", "o3"]);

    const r = await req("POST", `/v1/evaluators/${id}/calibrations`, "rw", {
      from: "2026-12-01T00:00:00.000Z",
      to: "2026-12-31T00:00:00.000Z",
      groundTruth: { source: "span_evaluation", name: "outcome" },
      mapping: { pass: ["success"], fail: ["failure"] },
    });
    expect(r.status).toBe(200);
    const run = (await r.json()) as { n: number; confusion: Record<string, number>; falsePassRate: number };
    expect(run.n).toBe(3);
    expect(run.confusion).toEqual({ truePass: 1, falsePass: 1, falseFail: 0, trueFail: 1 });
    expect(run.falsePassRate).toBeCloseTo(0.5, 12);

    const self = await req("POST", `/v1/evaluators/${id}/calibrations`, "rw", {
      from: "2026-12-01T00:00:00.000Z",
      to: "2026-12-31T00:00:00.000Z",
      groundTruth: { source: "span_evaluation", name: "helpful" },
      mapping: { pass: ["pass"], fail: ["fail"] },
    });
    expect(self.status).toBe(400);
  });
  it("resolves a trace with two outcome labels by the truth resolution the request names", async () => {
    // 10 traces, the judge's verdict on the root span, the outcome on later spans of their own.
    // 7 carry one outcome: 3 judge pass and released, 1 pass and sent_back, 2 fail and sent_back,
    // 1 fail and released. 3 are judged pass, sent back first and released later.
    // By hand:
    //   single: the 3 are excluded; TP 3, FP 1, FN 1, TN 2, false pass rate 1/(1+2) = 1/3
    //   latest: the 3 are released, TP 6, FP 1, FN 1, TN 2, false pass rate 1/3
    //   worst:  the 3 are sent_back, TP 3, FP 4, FN 1, TN 2, false pass rate 4/(4+2) = 2/3
    const MINUTE = 60_000_000_000n;
    const once = (label: string) => [{ label, afterNs: MINUTE }];
    const cases: { verdict: string; laterOutcomes: LaterOutcome[] }[] = [
      ...Array.from({ length: 3 }, () => ({ verdict: "pass", laterOutcomes: once("released") })),
      { verdict: "pass", laterOutcomes: once("sent_back") },
      ...Array.from({ length: 2 }, () => ({ verdict: "fail", laterOutcomes: once("sent_back") })),
      { verdict: "fail", laterOutcomes: once("released") },
      ...Array.from({ length: 3 }, () => ({
        verdict: "pass",
        // Listed released first, so its span id sorts first: only the span times say it is the later one.
        laterOutcomes: [
          { label: "released", afterNs: 2n * MINUTE },
          { label: "sent_back", afterNs: MINUTE },
        ],
      })),
    ];
    const traceIds = cases.map((_, i) => `r${i}`);
    for (const [i, c] of cases.entries()) await ingest(traceIds[i]!, c);
    const id = await createJudge("helpful", stubA.url, "model-a", "LOOPTRACE_JUDGE_KEY_A");
    expect((await runToEnd(id, traceIds)).scored).toBe(10);

    const calibrate = async (truthResolution?: string) => {
      const r = await req("POST", `/v1/evaluators/${id}/calibrations`, "rw", {
        from: "2026-12-01T00:00:00.000Z",
        to: "2026-12-31T00:00:00.000Z",
        groundTruth: { source: "span_evaluation", name: "outcome" },
        mapping: { pass: ["released"], fail: ["sent_back"] },
        ...(truthResolution !== undefined ? { truthResolution } : {}),
      });
      expect(r.status).toBe(200);
      return (await r.json()) as {
        truthResolution: string;
        n: number;
        confusion: Record<string, number>;
        falsePassRate: number;
        excluded: Record<string, number>;
        pairedBy: Record<string, number>;
      };
    };

    const worst = await calibrate("worst");
    expect(worst).toMatchObject({
      truthResolution: "worst",
      n: 10,
      confusion: { truePass: 3, falsePass: 4, falseFail: 1, trueFail: 2 },
      excluded: { noGroundTruth: 0, ambiguous: 0, unmappedJudge: 0, unmappedGroundTruth: 0 },
      pairedBy: { sameSpan: 0, single: 7, latest: 0, worst: 3 },
    });
    expect(worst.falsePassRate).toBeCloseTo(2 / 3, 12);

    const latest = await calibrate("latest");
    expect(latest).toMatchObject({
      truthResolution: "latest",
      n: 10,
      confusion: { truePass: 6, falsePass: 1, falseFail: 1, trueFail: 2 },
      pairedBy: { sameSpan: 0, single: 7, latest: 3, worst: 0 },
    });
    expect(latest.falsePassRate).toBeCloseTo(1 / 3, 12);

    // No field: today's behaviour, so an existing caller sees the same numbers.
    const byDefault = await calibrate();
    expect(byDefault).toMatchObject({
      truthResolution: "single",
      n: 7,
      confusion: { truePass: 3, falsePass: 1, falseFail: 1, trueFail: 2 },
      excluded: { noGroundTruth: 0, ambiguous: 3, unmappedJudge: 0, unmappedGroundTruth: 0 },
      pairedBy: { sameSpan: 0, single: 7, latest: 0, worst: 0 },
    });
    expect(byDefault.falsePassRate).toBeCloseTo(1 / 3, 12);

    const listed = (await (await req("GET", `/v1/evaluators/${id}/calibrations`, "ro")).json()) as {
      calibrations: { truthResolution: string; pairedBy: unknown }[];
    };
    expect(listed.calibrations.map((c) => c.truthResolution).sort()).toEqual(["latest", "single", "worst"]);
    expect(listed.calibrations.find((c) => c.truthResolution === "worst")?.pairedBy).toEqual(worst.pairedBy);
  });
  it("orders annotations by when they were written under latest", async () => {
    // One trace judged pass; a person wrote "up" on a span of it, then "down" on the whole trace.
    // Without the time, a tie would pick the span's label; only the write order picks the trace's.
    await ingest("a1", { verdict: "pass", laterOutcomes: [{ label: "ignored", afterNs: 1_000n }] });
    const id = await createJudge("helpful", stubA.url, "model-a", "LOOPTRACE_JUDGE_KEY_A");
    await runToEnd(id, ["a1"]);
    const onSpan = await req("POST", "/v1/traces/a1/annotations", "rw", {
      name: "feedback",
      label: "up",
      spanId: "outcome-0-a1",
    });
    expect(onSpan.status).toBe(200);
    await new Promise((r) => setTimeout(r, 5));
    expect((await req("POST", "/v1/traces/a1/annotations", "rw", { name: "feedback", label: "down" })).status).toBe(200);

    const calibrate = async (truthResolution: string) =>
      (await (
        await req("POST", `/v1/evaluators/${id}/calibrations`, "rw", {
          from: "2026-12-01T00:00:00.000Z",
          to: "2026-12-31T00:00:00.000Z",
          groundTruth: { source: "annotation", name: "feedback" },
          mapping: { pass: ["up"], fail: ["down"] },
          truthResolution,
        })
      ).json()) as { confusion: Record<string, number> };
    expect((await calibrate("latest")).confusion).toEqual({ truePass: 0, falsePass: 1, falseFail: 0, trueFail: 0 });
  });
  it("calibrates the judge against the labeling queue's resolutions, the latest review of a span winning", async () => {
    // Four traces the judge passes, each root span enqueued for a person to review.
    //   q0: resolved "fail", so the judge's pass is a false pass.
    //   q1: resolved "pass".
    //   q2: resolved "fail", enqueued again and resolved "pass": the later review stands.
    //   q3: enqueued and never resolved, so it has no ground truth.
    // By hand: TP 2 (q1, q2), FP 1 (q0), n 3, false pass rate 1/1, one verdict with no ground truth.
    const traceIds = ["q0", "q1", "q2", "q3"];
    for (const t of traceIds) await ingest(t, { verdict: "pass" });
    const id = await createJudge("helpful", stubA.url, "model-a", "LOOPTRACE_JUDGE_KEY_A");
    expect((await runToEnd(id, traceIds)).scored).toBe(4);

    const review = async (traceId: string, label?: string): Promise<void> => {
      const queued = await req("POST", `/v1/traces/${traceId}/enqueue-for-labeling`, "rw", { spanId: `root-${traceId}` });
      expect(queued.status).toBe(200);
      if (label === undefined) return;
      const itemId = ((await queued.json()) as { id: string }).id;
      expect((await req("POST", `/v1/labeling-queue/${itemId}/resolve`, "rw", { label })).status).toBe(200);
    };
    await review("q0", "fail");
    await review("q1", "pass");
    await review("q2", "fail");
    await new Promise((r) => setTimeout(r, 5));
    await review("q2", "pass");
    await review("q3");
    // Another workspace's review of the same span is not this workspace's ground truth.
    const elsewhere = await req("POST", "/v1/traces/q1/enqueue-for-labeling", "other", { spanId: "root-q1" });
    const elsewhereId = ((await elsewhere.json()) as { id: string }).id;
    expect((await req("POST", `/v1/labeling-queue/${elsewhereId}/resolve`, "other", { label: "fail" })).status).toBe(200);

    const r = await req("POST", `/v1/evaluators/${id}/calibrations`, "rw", {
      from: "2026-12-01T00:00:00.000Z",
      to: "2026-12-31T00:00:00.000Z",
      groundTruth: { source: "labeling_queue" },
      mapping: { pass: ["pass"], fail: ["fail"] },
    });
    expect(r.status).toBe(200);
    const run = (await r.json()) as { falsePassRate: number } & Record<string, unknown>;
    expect(run).toMatchObject({
      groundTruth: { source: "labeling_queue" },
      n: 3,
      confusion: { truePass: 2, falsePass: 1, falseFail: 0, trueFail: 0 },
      excluded: { noGroundTruth: 1, ambiguous: 0, unmappedJudge: 0, unmappedGroundTruth: 0 },
      pairedBy: { sameSpan: 3, single: 0, latest: 0, worst: 0 },
    });
    expect(run.falsePassRate).toBe(1);

    const listed = (await (await req("GET", `/v1/evaluators/${id}/calibrations`, "ro")).json()) as {
      calibrations: unknown[];
    };
    expect(listed.calibrations).toEqual([run]);
  });

  it("pairs a resolution on another span of a trace by the truth resolution", async () => {
    // The judge passes the root; a person reviewed a later span of the trace, first "pass", then "fail".
    await ingest("q9", { verdict: "pass", laterOutcomes: [{ label: "ignored", afterNs: 1_000n }] });
    const id = await createJudge("helpful", stubA.url, "model-a", "LOOPTRACE_JUDGE_KEY_A");
    await runToEnd(id, ["q9"]);
    for (const label of ["pass", "fail"]) {
      const queued = await req("POST", "/v1/traces/q9/enqueue-for-labeling", "rw", { spanId: "outcome-0-q9" });
      const itemId = ((await queued.json()) as { id: string }).id;
      expect((await req("POST", `/v1/labeling-queue/${itemId}/resolve`, "rw", { label })).status).toBe(200);
      await new Promise((r) => setTimeout(r, 5));
    }
    const r = await req("POST", `/v1/evaluators/${id}/calibrations`, "rw", {
      from: "2026-12-01T00:00:00.000Z",
      to: "2026-12-31T00:00:00.000Z",
      groundTruth: { source: "labeling_queue" },
      mapping: { pass: ["pass"], fail: ["fail"] },
    });
    expect(r.status).toBe(200);
    // One label per span: the span's later review, read as the trace's only label.
    expect(await r.json()).toMatchObject({
      confusion: { truePass: 0, falsePass: 1, falseFail: 0, trueFail: 0 },
      pairedBy: { sameSpan: 0, single: 1, latest: 0, worst: 0 },
    });
  });

  it("calibrates a judge only against the resolutions of the review named after it", async () => {
    // One span the judge passes, reviewed twice: under judge_a a person says "fail", under judge_b "pass".
    await ingest("n1", { verdict: "pass" });
    const id = await createJudge("helpful", stubA.url, "model-a", "LOOPTRACE_JUDGE_KEY_A");
    expect((await runToEnd(id, ["n1"])).scored).toBe(1);
    const review = async (name: string, label: string): Promise<string> => {
      const queued = await req("POST", "/v1/traces/n1/enqueue-for-labeling", "rw", { spanId: "root-n1", name });
      expect(queued.status).toBe(200);
      const item = (await queued.json()) as { id: string; name?: string };
      expect(item.name).toBe(name);
      expect((await req("POST", `/v1/labeling-queue/${item.id}/resolve`, "rw", { label })).status).toBe(200);
      return item.id;
    };
    const itemA = await review("judge_a", "fail");
    await new Promise((r) => setTimeout(r, 5));
    await review("judge_b", "pass");

    const calibrate = async (name: string) => {
      const r = await req("POST", `/v1/evaluators/${id}/calibrations`, "rw", {
        from: "2026-12-01T00:00:00.000Z",
        to: "2026-12-31T00:00:00.000Z",
        groundTruth: { source: "labeling_queue", name },
        mapping: { pass: ["pass"], fail: ["fail"] },
      });
      expect(r.status).toBe(200);
      return (await r.json()) as Record<string, unknown>;
    };
    // judge_b's later "pass" is not judge_a's truth: the judge's pass pairs only with the "fail".
    expect(await calibrate("judge_a")).toMatchObject({
      groundTruth: { source: "labeling_queue", name: "judge_a" },
      n: 1,
      confusion: { truePass: 0, falsePass: 1, falseFail: 0, trueFail: 0 },
      pairedBy: { sameSpan: 1, single: 0, latest: 0, worst: 0 },
    });
    expect(await calibrate("judge_b")).toMatchObject({
      groundTruth: { source: "labeling_queue", name: "judge_b" },
      n: 1,
      confusion: { truePass: 1, falsePass: 0, falseFail: 0, trueFail: 0 },
    });

    // The queue lists by review name.
    const listed = (await (await req("GET", "/v1/labeling-queue?name=judge_a", "ro")).json()) as {
      items: { id: string; name?: string }[];
      total: number;
    };
    expect(listed.total).toBe(1);
    expect(listed.items.map((i) => [i.id, i.name])).toEqual([[itemA, "judge_a"]]);
  });

  it("enqueues and calibrates with no review name as before, reading every resolution of the workspace", async () => {
    await ingest("u1", { verdict: "pass" });
    const id = await createJudge("helpful", stubA.url, "model-a", "LOOPTRACE_JUDGE_KEY_A");
    await runToEnd(id, ["u1"]);
    const queued = await req("POST", "/v1/traces/u1/enqueue-for-labeling", "rw", { spanId: "root-u1" });
    expect(queued.status).toBe(200);
    const item = (await queued.json()) as Record<string, unknown>;
    expect(item).not.toHaveProperty("name");
    // Enqueue with no name stays idempotent while the item is pending.
    const again = (await (await req("POST", "/v1/traces/u1/enqueue-for-labeling", "rw", { spanId: "root-u1" })).json()) as {
      id: string;
    };
    expect(again.id).toBe(item["id"]);
    expect((await req("POST", `/v1/labeling-queue/${String(item["id"])}/resolve`, "rw", { label: "fail" })).status).toBe(200);
    // A later review under a name is still a resolution of the workspace, and the latest one.
    await new Promise((r) => setTimeout(r, 5));
    const named = (await (
      await req("POST", "/v1/traces/u1/enqueue-for-labeling", "rw", { spanId: "root-u1", name: "judge_b" })
    ).json()) as { id: string };
    expect((await req("POST", `/v1/labeling-queue/${named.id}/resolve`, "rw", { label: "pass" })).status).toBe(200);

    const r = await req("POST", `/v1/evaluators/${id}/calibrations`, "rw", {
      from: "2026-12-01T00:00:00.000Z",
      to: "2026-12-31T00:00:00.000Z",
      groundTruth: { source: "labeling_queue" },
      mapping: { pass: ["pass"], fail: ["fail"] },
    });
    expect(r.status).toBe(200);
    const run = (await r.json()) as { groundTruth: unknown } & Record<string, unknown>;
    expect(run.groundTruth).toEqual({ source: "labeling_queue" });
    expect(run).toMatchObject({ n: 1, confusion: { truePass: 1, falsePass: 0, falseFail: 0, trueFail: 0 } });
    const all = (await (await req("GET", "/v1/labeling-queue", "ro")).json()) as { total: number };
    expect(all.total).toBe(2);
  });

  it("refuses a review name that is blank, too long or not a string", async () => {
    await ingest("b1", { verdict: "pass" });
    for (const name of ["", "   ", "x".repeat(129), 7]) {
      const r = await req("POST", "/v1/traces/b1/enqueue-for-labeling", "rw", { spanId: "root-b1", name });
      expect(r.status).toBe(400);
    }
    const id = await createJudge("helpful", stubA.url, "model-a", "LOOPTRACE_JUDGE_KEY_A");
    const r = await req("POST", `/v1/evaluators/${id}/calibrations`, "rw", {
      from: "2026-12-01T00:00:00.000Z",
      to: "2026-12-31T00:00:00.000Z",
      groundTruth: { source: "labeling_queue", name: "" },
      mapping: { pass: ["pass"], fail: ["fail"] },
    });
    expect(r.status).toBe(400);
  });

  it("exports only the resolved items of one review when the export names it", async () => {
    for (const t of ["e1", "e2"]) await ingest(t, { verdict: "pass" });
    for (const [traceId, name] of [["e1", "judge_a"], ["e2", "judge_b"]] as const) {
      const queued = (await (
        await req("POST", `/v1/traces/${traceId}/enqueue-for-labeling`, "rw", { spanId: `root-${traceId}`, name })
      ).json()) as { id: string };
      expect((await req("POST", `/v1/labeling-queue/${queued.id}/resolve`, "rw", { label: "pass" })).status).toBe(200);
    }
    const onlyA = await req("POST", "/v1/labeling-queue/export-as-dataset", "rw", { name: "golden-a", reviewName: "judge_a" });
    expect(onlyA.status).toBe(200);
    expect(((await onlyA.json()) as { itemCount: number }).itemCount).toBe(1);
    const every = await req("POST", "/v1/labeling-queue/export-as-dataset", "rw", { name: "golden-all" });
    expect(((await every.json()) as { itemCount: number }).itemCount).toBe(2);
  });
});

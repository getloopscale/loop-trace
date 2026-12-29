import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

import { afterEach, describe, expect, it, vi } from "vitest";

import { evaluatorRecordSchema } from "./advanced-responses.js";
import {
  DecisionsError,
  EvaluatorDecisions,
  OpenAIDecisionsClient,
  decisionsCostUsd,
  decisionsCalibrationLabels,
  decisionsInput,
  decisionsPromptHash,
  decisionsRequest,
  decisionsVerdict,
  parseDecisionsKeyPolicy,
  parseDecisionsServerConfig,
} from "./decisions.js";
import { decisionsConfigSchema, type DecisionsConfig } from "./decisions-config.js";
import { runEvaluator, type EngineDeps } from "./evaluator-engine.js";
import { evaluatorSchema } from "./evaluator.js";
import type { EvaluatorRecord } from "./evaluator-repository.js";
import type { Verdict } from "./verdict.js";
import type { SpanRepository, TraceTreeNode } from "../observability/span-repository.js";

const here = dirname(fileURLToPath(import.meta.url));
/** The answer shape of `POST /v1/decisions` for one choice question, as the API reference documents it. */
const CHOICE_ANSWER = JSON.parse(readFileSync(join(here, "__fixtures__", "decisions-choice-answer.json"), "utf8")) as unknown;

const KEY_ENV = "LOOPTRACE_JUDGE_KEY_OPENAI";
const KEY = "not-a-real-openai-key";
/** The key may be used by the workspace `ws` only. */
const POLICY = parseDecisionsKeyPolicy({ [`${KEY_ENV}_WORKSPACES`]: "ws" });

const baseConfig = {
  instructions: "Will this pass be released without rework?",
  choices: [
    { value: "released", description: "Shipped as it is" },
    { value: "sent_back", description: "Needed rework" },
  ],
  passChoices: ["released"],
  apiKeyEnv: KEY_ENV,
};

function config(over: Record<string, unknown> = {}): DecisionsConfig {
  return decisionsConfigSchema.parse({ ...baseConfig, ...over });
}

function issuesOf(raw: Record<string, unknown>): string[] {
  const parsed = evaluatorSchema.safeParse({ name: "luna", kind: "decisions", config: raw });
  if (parsed.success) return [];
  return parsed.error.issues.map((i) => i.path.join("."));
}

describe("decisions evaluator config", () => {
  it("accepts a choice question and fills the model and the input fields", () => {
    const parsed = evaluatorSchema.parse({ name: "luna", kind: "decisions", config: baseConfig });
    expect(parsed.kind).toBe("decisions");
    expect(parsed.config).toMatchObject({ model: "gpt-6-luna", inputFields: ["input", "output"], passChoices: ["released"] });
  });

  it("refuses a config without instructions", () => {
    const { instructions: _omit, ...rest } = baseConfig;
    expect(issuesOf(rest)).toContain("config.instructions");
    expect(issuesOf({ ...baseConfig, instructions: "   " })).toContain("config.instructions");
  });

  it("refuses empty choices and a single choice", () => {
    expect(issuesOf({ ...baseConfig, choices: [] })).toContain("config.choices");
    expect(issuesOf({ ...baseConfig, choices: [{ value: "released" }] })).toContain("config.choices");
  });

  it("refuses an abstain band outside 0..1 or upside down", () => {
    expect(issuesOf({ ...baseConfig, abstainBand: { min: -0.1, max: 0.5 } })).toContain("config.abstainBand.min");
    expect(issuesOf({ ...baseConfig, abstainBand: { min: 0.4, max: 1.2 } })).toContain("config.abstainBand.max");
    expect(issuesOf({ ...baseConfig, abstainBand: { min: 0.6, max: 0.4 } })).toContain("config.abstainBand.min");
  });

  it("refuses a pass choice that is not a choice, a repeated choice and the abstain label as a choice", () => {
    expect(issuesOf({ ...baseConfig, passChoices: ["shipped"] })).toContain("config.passChoices.0");
    expect(issuesOf({ ...baseConfig, choices: [{ value: "released" }, { value: "released" }] })).toContain("config.choices.1.value");
    expect(issuesOf({ ...baseConfig, choices: [{ value: "released" }, { value: "abstain" }] })).toContain("config.choices.1.value");
  });

  it("refuses an empty list of pass choices, a repeated pass choice and the old single passChoice", () => {
    expect(issuesOf({ ...baseConfig, passChoices: [] })).toContain("config.passChoices");
    expect(issuesOf({ ...baseConfig, passChoices: ["released", "released"] })).toContain("config.passChoices.1");
    const { passChoices: _omit, ...withoutList } = baseConfig;
    expect(issuesOf({ ...withoutList, passChoice: "released" })).toContain("config");
  });

  it("takes the name of the env var that holds the key, never the key", () => {
    expect(issuesOf({ ...baseConfig, apiKeyEnv: "LOOPTRACE_PG_URI" })).toContain("config.apiKeyEnv");
    expect(issuesOf({ ...baseConfig, apiKey: KEY })).toContain("config");
  });

  it("refuses a workspace allowlist variable as the key env", () => {
    expect(issuesOf({ ...baseConfig, apiKeyEnv: `${KEY_ENV}_WORKSPACES` })).toContain("config.apiKeyEnv");
  });

  it("refuses an unknown input field", () => {
    expect(issuesOf({ ...baseConfig, inputFields: ["input", "prompt"] })).toContain("config.inputFields.1");
  });
});

describe("the default calibration labels of a decisions evaluator", () => {
  it("counts every pass choice as pass and every other choice as fail", () => {
    const four = config({
      choices: [{ value: "efficient" }, { value: "minor_waste" }, { value: "wasteful" }, { value: "runaway" }],
      passChoices: ["efficient", "minor_waste"],
    });
    expect(decisionsCalibrationLabels(four)).toEqual({ pass: ["efficient", "minor_waste"], fail: ["wasteful", "runaway"] });
  });
});

/** A root span that called one tool. */
function tree(over: Partial<TraceTreeNode> = {}): TraceTreeNode {
  return {
    spanId: "root",
    traceId: "t1",
    name: "agent",
    startTimeUnixNano: "1",
    endTimeUnixNano: "9",
    inputValue: "fix the flaky test",
    outputValue: "patched retry loop",
    children: [
      {
        spanId: "tool-1",
        traceId: "t1",
        name: "execute_tool bash",
        startTimeUnixNano: "2",
        endTimeUnixNano: "3",
        attributes: { "gen_ai.operation.name": "execute_tool", "gen_ai.tool.name": "bash", "gen_ai.tool.call.arguments": '{"cmd":"pnpm test"}' },
        children: [],
      },
    ],
    ...over,
  } as unknown as TraceTreeNode;
}

describe("the input a decision is asked about", () => {
  it("joins the fields the config names, in their order", () => {
    expect(decisionsInput(tree(), ["input", "output"])).toBe("Input:\nfix the flaky test\n\nOutput:\npatched retry loop");
    expect(decisionsInput(tree(), ["output", "tool_calls"])).toBe('Output:\npatched retry loop\n\nTool calls:\n- bash {"cmd":"pnpm test"}');
  });

  it("is empty when the span has none of the fields", () => {
    expect(decisionsInput(tree({ inputValue: undefined, outputValue: "  " } as Partial<TraceTreeNode>), ["input", "output"])).toBe("");
  });
});

describe("the request sent to the Decisions API", () => {
  it("asks one choice question named label with the instructions and the choices", () => {
    expect(decisionsRequest(config(), "Input:\nx")).toEqual({
      model: "gpt-6-luna",
      input: "Input:\nx",
      questions: [
        {
          name: "label",
          type: "choice",
          instructions: "Will this pass be released without rework?",
          choices: [
            { value: "released", description: "Shipped as it is" },
            { value: "sent_back", description: "Needed rework" },
          ],
        },
      ],
    });
  });

  it("hashes the question, so a changed instruction or choice shows on its verdicts", () => {
    const hash = decisionsPromptHash(config());
    expect(hash).toMatch(/^sha256:[0-9a-f]{64}$/);
    expect(decisionsPromptHash(config({ instructions: "Other?" }))).not.toBe(hash);
    expect(decisionsPromptHash(config({ abstainBand: { min: 0.4, max: 0.6 } }))).toBe(hash);
  });
});

describe("reading an answer of the Decisions API", () => {
  it("labels the chosen value, scores the passing probability and prices the input tokens", () => {
    const verdict = decisionsVerdict(config(), CHOICE_ANSWER);
    expect(verdict).toEqual({
      label: "released",
      score: 0.91,
      explanation: "probabilities: released 0.910, sent_back 0.090; confidence 0.800",
      costUsd: expect.closeTo(0.0000274, 15),
      promptHash: decisionsPromptHash(config()),
    });
  });

  it("scores the passing probability when the model chose another value", () => {
    const answer = {
      answers: [
        {
          type: "choice",
          name: "label",
          choice: "sent_back",
          probabilities: [
            { value: "sent_back", probability: 0.7 },
            { value: "released", probability: 0.3 },
          ],
          confidence: 0.6,
        },
      ],
      usage: { input_tokens: 10, output_tokens: 0 },
    };
    expect(decisionsVerdict(config(), answer)).toMatchObject({ label: "sent_back", score: 0.3 });
  });

  it("scores the sum of the pass choices' probabilities and applies the band to that sum", () => {
    const fourLabels = {
      choices: [{ value: "efficient" }, { value: "minor_waste" }, { value: "wasteful" }, { value: "runaway" }],
      abstainBand: { min: 0.92, max: 0.93999 },
    };
    const answer = {
      answers: [
        {
          type: "choice",
          name: "label",
          choice: "efficient",
          probabilities: [
            { value: "efficient", probability: 0.5 },
            { value: "minor_waste", probability: 0.45 },
            { value: "wasteful", probability: 0.03 },
            { value: "runaway", probability: 0.02 },
          ],
        },
      ],
      usage: { input_tokens: 10, output_tokens: 0 },
    };
    const both = decisionsVerdict(config({ ...fourLabels, passChoices: ["efficient", "minor_waste"] }), answer);
    expect(both.label).toBe("efficient");
    expect(both.score).toBeCloseTo(0.95, 10);
    expect(decisionsVerdict(config({ ...fourLabels, passChoices: ["efficient"] }), answer)).toMatchObject({ label: "efficient", score: 0.5 });
    const inside = decisionsVerdict(config({ ...fourLabels, abstainBand: { min: 0.9, max: 0.96 }, passChoices: ["efficient", "minor_waste"] }), answer);
    expect(inside.label).toBe("abstain");
    expect(inside.score).toBeUndefined();
  });

  it("abstains with no score when the passing probability is inside the band", () => {
    const verdict = decisionsVerdict(config({ abstainBand: { min: 0.85, max: 0.95 } }), CHOICE_ANSWER);
    expect(verdict.label).toBe("abstain");
    expect(verdict.score).toBeUndefined();
    expect(verdict.explanation).toBe(
      "passing probability 0.910 is inside the abstain band 0.850 to 0.950; probabilities: released 0.910, sent_back 0.090; confidence 0.800",
    );
    expect(verdict.costUsd).toBeCloseTo(274e-7, 15);
  });

  it("decides outside the band, both ends included in it", () => {
    expect(decisionsVerdict(config({ abstainBand: { min: 0.2, max: 0.5 } }), CHOICE_ANSWER).label).toBe("released");
    expect(decisionsVerdict(config({ abstainBand: { min: 0.91, max: 0.91 } }), CHOICE_ANSWER).label).toBe("abstain");
  });

  it("abstains on a refusal and still records its cost", () => {
    const verdict = decisionsVerdict(config(), { answers: [{ type: "refusal", name: "label" }], usage: { input_tokens: 50, output_tokens: 0 } });
    expect(verdict).toEqual({
      label: "abstain",
      explanation: "the model refused to answer",
      costUsd: expect.closeTo(0.000005, 15),
      promptHash: decisionsPromptHash(config()),
    });
  });

  it("fails closed on an answer it cannot read", () => {
    const bad: unknown[] = [
      "not an object",
      { answers: [] },
      { answers: [{ type: "choice", name: "other", choice: "released", probabilities: [{ value: "released", probability: 1 }] }] },
      { answers: [{ type: "choice", name: "label", choice: "maybe", probabilities: [{ value: "released", probability: 1 }] }] },
      { answers: [{ type: "choice", name: "label", choice: "sent_back", probabilities: [{ value: "sent_back", probability: 1 }] }] },
      { answers: [{ type: "choice", name: "label", choice: "released", probabilities: [{ value: "released", probability: 1.4 }] }] },
    ];
    for (const body of bad) expect(() => decisionsVerdict(config(), body)).toThrow(DecisionsError);
  });

  it("leaves the cost out when the answer reports no usage", () => {
    const { usage: _u, ...noUsage } = CHOICE_ANSWER as Record<string, unknown>;
    expect(decisionsVerdict(config(), noUsage).costUsd).toBeUndefined();
    expect(decisionsCostUsd({ input_tokens: 1_000_000, output_tokens: 99 })).toBeCloseTo(0.1, 12);
  });
});

/** Records each request and answers with `answer` and `status`, like the Decisions API. */
function recordingFetch(answer: unknown, status = 200) {
  const calls: { url: string; authorization: string | null; body: unknown }[] = [];
  const fetchImpl = (async (url: string, init: RequestInit) => {
    calls.push({ url, authorization: new Headers(init.headers).get("authorization"), body: JSON.parse(String(init.body)) as unknown });
    return new Response(JSON.stringify(answer), { status });
  }) as unknown as typeof fetch;
  return { calls, fetchImpl };
}

describe("the Decisions API client", () => {
  it("posts to /decisions with the key as a bearer token", async () => {
    const { calls, fetchImpl } = recordingFetch(CHOICE_ANSWER);
    const client = new OpenAIDecisionsClient({ baseUrl: "https://api.openai.com/v1/", apiKey: KEY }, fetchImpl);
    const body = await client.decide(decisionsRequest(config(), "x"));
    expect(body).toEqual(CHOICE_ANSWER);
    expect(calls).toHaveLength(1);
    expect(calls[0]!.url).toBe("https://api.openai.com/v1/decisions");
    expect(calls[0]!.authorization).toBe(`Bearer ${KEY}`);
  });

  it("names the status and the error code of a refused call, never the key or the provider's message", async () => {
    const { fetchImpl } = recordingFetch({ error: { code: "invalid_api_key", message: `Incorrect API key provided: ${KEY}` } }, 401);
    const client = new OpenAIDecisionsClient({ baseUrl: "https://api.openai.com/v1", apiKey: KEY }, fetchImpl);
    const err = await client.decide(decisionsRequest(config(), "x")).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(DecisionsError);
    expect((err as Error).message).toBe("decisions endpoint returned 401 (invalid_api_key)");
  });
});

describe("the server's Decisions API setting", () => {
  it("is off until LOOPTRACE_DECISIONS_BASE_URL is set", () => {
    expect(parseDecisionsServerConfig({})).toBeNull();
    expect(parseDecisionsServerConfig({ LOOPTRACE_DECISIONS_BASE_URL: "https://api.openai.com/v1" })).toEqual({ baseUrl: "https://api.openai.com/v1" });
  });

  it("stops startup on a base URL that is not http or https", () => {
    expect(() => parseDecisionsServerConfig({ LOOPTRACE_DECISIONS_BASE_URL: "file:///etc/passwd" })).toThrow(/LOOPTRACE_DECISIONS_BASE_URL/);
  });
});

function rec(over: Record<string, unknown> = {}): EvaluatorRecord {
  const ev = evaluatorSchema.parse({ name: "luna", kind: "decisions", config: { ...baseConfig, ...over } });
  return { ...ev, id: "e1", createdAt: "2026-12-29T00:00:00Z" } as EvaluatorRecord;
}

function engineDeps(decisions: EvaluatorDecisions | undefined, node: TraceTreeNode = tree()) {
  const writes: { spanId: string; name: string; verdict: Verdict }[] = [];
  const evaluatorRepo = {
    writeVerdict: async (_ws: string, span: { spanId: string }, name: string, verdict: Verdict) => {
      writes.push({ spanId: span.spanId, name, verdict });
    },
  } as unknown as EngineDeps["evaluatorRepo"];
  const spanRepo = {
    listTraces: async () => ({ traces: [{ traceId: "t1" }] }),
    getTraceTree: async () => node,
  } as unknown as SpanRepository;
  const d: EngineDeps = { evaluatorRepo, spanRepo, judge: null, backfillMax: 500, ...(decisions ? { decisions } : {}) };
  return { d, writes };
}

describe("which workspaces may use a decisions key", () => {
  it("reads each key's allowlist from LOOPTRACE_JUDGE_KEY_<NAME>_WORKSPACES", () => {
    const policy = parseDecisionsKeyPolicy({
      LOOPTRACE_JUDGE_KEY_OPENAI_WORKSPACES: " ws-a , ws-b ",
      LOOPTRACE_JUDGE_KEY_OTHER_WORKSPACES: "ws-c",
      LOOPTRACE_JUDGE_KEY_OPENAI: KEY,
    });
    expect([...policy.entries()].map(([k, v]) => [k, [...v]])).toEqual([
      ["LOOPTRACE_JUDGE_KEY_OPENAI", ["ws-a", "ws-b"]],
      ["LOOPTRACE_JUDGE_KEY_OTHER", ["ws-c"]],
    ]);
  });

  it("stops startup on an empty allowlist or an entry that is not a workspace id", () => {
    expect(() => parseDecisionsKeyPolicy({ LOOPTRACE_JUDGE_KEY_OPENAI_WORKSPACES: " , " })).toThrow(/LOOPTRACE_JUDGE_KEY_OPENAI_WORKSPACES/);
    expect(() => parseDecisionsKeyPolicy({ LOOPTRACE_JUDGE_KEY_OPENAI_WORKSPACES: "ws a" })).toThrow(/LOOPTRACE_JUDGE_KEY_OPENAI_WORKSPACES/);
  });

  it("lets a listed workspace use the key and refuses every other one, and a key with no allowlist", () => {
    const decisions = new EvaluatorDecisions({ baseUrl: "https://x/v1", keyPolicy: POLICY, env: { [KEY_ENV]: KEY } });
    expect(decisions.refusal(KEY_ENV, "ws")).toBeNull();
    expect(decisions.refusal(KEY_ENV, "ws-other")).toBe(`DECISIONS_KEY_NOT_ALLOWED: this workspace may not use the key env ${KEY_ENV}`);
    expect(decisions.refusal("LOOPTRACE_JUDGE_KEY_UNLISTED", "ws")).toBe(
      "DECISIONS_KEY_NOT_ALLOWED: this workspace may not use the key env LOOPTRACE_JUDGE_KEY_UNLISTED",
    );
  });

  it("refuses in the same words whether the key env is set or not", () => {
    const set = new EvaluatorDecisions({ baseUrl: "https://x/v1", keyPolicy: POLICY, env: { [KEY_ENV]: KEY } });
    const unset = new EvaluatorDecisions({ baseUrl: "https://x/v1", keyPolicy: POLICY, env: {} });
    expect(set.refusal(KEY_ENV, "ws-other")).toBe(unset.refusal(KEY_ENV, "ws-other"));
    const unlistedSet = new EvaluatorDecisions({ baseUrl: "https://x/v1", keyPolicy: new Map(), env: { [KEY_ENV]: KEY } });
    const unlistedUnset = new EvaluatorDecisions({ baseUrl: "https://x/v1", keyPolicy: new Map(), env: {} });
    expect(unlistedSet.refusal(KEY_ENV, "ws")).toBe(unlistedUnset.refusal(KEY_ENV, "ws"));
  });
});

describe("running a decisions evaluator", () => {
  afterEach(() => vi.restoreAllMocks());

  it("writes the verdict with its label, score, cost and question hash", async () => {
    const { calls, fetchImpl } = recordingFetch(CHOICE_ANSWER);
    const decisions = new EvaluatorDecisions({ baseUrl: "https://api.openai.com/v1", keyPolicy: POLICY, env: { [KEY_ENV]: KEY }, fetchImpl });
    const { d, writes } = engineDeps(decisions);
    const result = await runEvaluator(rec({ inputFields: ["input", "tool_calls"] }), {}, "ws", d);
    expect(result).toMatchObject({ total: 1, written: 1, skipped: 0, errors: [] });
    expect(writes).toEqual([
      {
        spanId: "root",
        name: "luna",
        verdict: {
          label: "released",
          score: 0.91,
          explanation: "probabilities: released 0.910, sent_back 0.090; confidence 0.800",
          costUsd: expect.closeTo(0.0000274, 15),
          promptHash: decisionsPromptHash(config()),
          judgeModel: "gpt-6-luna",
        },
      },
    ]);
    expect((calls[0]!.body as { input: string }).input).toBe('Input:\nfix the flaky test\n\nTool calls:\n- bash {"cmd":"pnpm test"}');
  });

  it("skips a span with nothing to decide on and calls nothing", async () => {
    const { calls, fetchImpl } = recordingFetch(CHOICE_ANSWER);
    const decisions = new EvaluatorDecisions({ baseUrl: "https://api.openai.com/v1", keyPolicy: POLICY, env: { [KEY_ENV]: KEY }, fetchImpl });
    const { d, writes } = engineDeps(decisions, tree({ inputValue: undefined, outputValue: undefined } as Partial<TraceTreeNode>));
    const result = await runEvaluator(rec(), {}, "ws", d);
    expect(result).toMatchObject({ written: 0, skipped: 1, errors: [] });
    expect(writes).toEqual([]);
    expect(calls).toEqual([]);
  });

  it("fails each span closed when the server has no Decisions API or the key env is not set", async () => {
    const off = engineDeps(undefined);
    expect((await runEvaluator(rec(), {}, "ws", off.d)).errors).toEqual([
      { spanId: "root", reason: "decisions evaluators are not enabled on this server" },
    ]);
    const noKey = engineDeps(new EvaluatorDecisions({ baseUrl: "https://api.openai.com/v1", keyPolicy: POLICY, env: {} }));
    expect((await runEvaluator(rec(), {}, "ws", noKey.d)).errors).toEqual([
      { spanId: "root", reason: `decisions key env ${KEY_ENV} is not set` },
    ]);
    expect(off.writes).toEqual([]);
    expect(noKey.writes).toEqual([]);
  });

  it("fails each span closed for a workspace the key is not allowed to, and calls nothing", async () => {
    const { calls, fetchImpl } = recordingFetch(CHOICE_ANSWER);
    for (const env of [{ [KEY_ENV]: KEY }, {}]) {
      const decisions = new EvaluatorDecisions({ baseUrl: "https://api.openai.com/v1", keyPolicy: POLICY, env, fetchImpl });
      const { d, writes } = engineDeps(decisions);
      const result = await runEvaluator(rec(), {}, "ws-other", d);
      expect(result.errors).toEqual([
        { spanId: "root", reason: `DECISIONS_KEY_NOT_ALLOWED: this workspace may not use the key env ${KEY_ENV}` },
      ]);
      expect(writes).toEqual([]);
    }
    expect(calls).toEqual([]);
  });

  it("never puts the key in a run result, a log line or the evaluator record", async () => {
    const logged: unknown[] = [];
    for (const level of ["log", "info", "warn", "error", "debug"] as const) {
      vi.spyOn(console, level).mockImplementation((...args: unknown[]) => {
        logged.push(args);
      });
    }
    const { fetchImpl } = recordingFetch({ error: { code: "invalid_api_key", message: `Incorrect API key provided: ${KEY}` } }, 401);
    const decisions = new EvaluatorDecisions({ baseUrl: "https://api.openai.com/v1", keyPolicy: POLICY, env: { [KEY_ENV]: KEY }, fetchImpl });
    const { d } = engineDeps(decisions);
    const ev = rec();
    const result = await runEvaluator(ev, {}, "ws", d);
    expect(result.errors).toEqual([{ spanId: "root", reason: "decisions endpoint returned 401 (invalid_api_key)" }]);
    const record = evaluatorRecordSchema.parse(ev);
    expect(record.config).toMatchObject({ apiKeyEnv: KEY_ENV });
    expect(JSON.stringify([result, logged, record])).not.toContain(KEY);
  });
});

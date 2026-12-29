import { describe, it, expect } from "vitest";

import { runEvaluator, type EngineDeps } from "./evaluator-engine.js";
import { EvaluatorJudges } from "./judge-endpoint.js";
import { evaluatorSchema } from "./evaluator.js";
import type { EvaluatorRecord } from "./evaluator-repository.js";
import type { JudgeClient } from "./llm-judge.js";
import type { SpanRepository, TraceTreeNode } from "../observability/span-repository.js";

function rec(over: Record<string, unknown>): EvaluatorRecord {
  const ev = evaluatorSchema.parse({
    name: "quality",
    kind: "rule",
    config: { predicate: "" },
    ...over,
  });
  return { ...ev, id: "e1", createdAt: "2026-06-30T00:00:00Z" } as EvaluatorRecord;
}

/** A trace tree: root (no I/O) → one child with I/O. */
function tree(): TraceTreeNode {
  const child: TraceTreeNode = {
    spanId: "c", traceId: "t1", name: "child",
    startTimeUnixNano: "1", endTimeUnixNano: "2",
    inputValue: "hello", outputValue: "world",
    children: [],
  } as unknown as TraceTreeNode;
  return {
    spanId: "root", traceId: "t1", name: "root",
    startTimeUnixNano: "1", endTimeUnixNano: "2",
    children: [child],
  } as unknown as TraceTreeNode;
}

function deps(over: Partial<EngineDeps> = {}): { deps: EngineDeps; writes: { spanId: string; verdict: unknown }[] } {
  const writes: { spanId: string; verdict: unknown }[] = [];
  const evaluatorRepo = {
    writeVerdict: async (_ws: string, span: { spanId: string }, _n: string, verdict: unknown) => {
      writes.push({ spanId: span.spanId, verdict });
    },
    listEvaluators: async () => [],
  } as unknown as EngineDeps["evaluatorRepo"];
  const spanRepo = {
    listTraces: async () => ({ traces: [{ traceId: "t1" }] }),
    getTraceTree: async () => tree(),
  } as unknown as SpanRepository;
  return {
    writes,
    deps: { evaluatorRepo, spanRepo, judge: null, backfillMax: 500, ...over },
  };
}

describe("M36 run engine (T5.1)", () => {
  it("test_run_rule_evaluator_writes_pass_fail_verdicts", async () => {
    // default target = root span; empty predicate → pass
    const { deps: d, writes } = deps();
    const r = await runEvaluator(rec({}), {}, "ws", d);
    expect(r.written).toBe(1);
    expect(writes[0]!.spanId).toBe("root");
    expect(writes[0]!.verdict).toEqual({ score: 1, label: "pass" });
  });

  it("test_target_selector_picks_matching_spans", async () => {
    // target selects the child (name:child); rule predicate empty → pass on it
    const { deps: d, writes } = deps();
    const r = await runEvaluator(rec({ target: "name:child" }), {}, "ws", d);
    expect(r.written).toBe(1);
    expect(writes[0]!.spanId).toBe("c");
  });

  it("test_disabled_evaluator_is_noop", async () => {
    const { deps: d, writes } = deps();
    const r = await runEvaluator(rec({ enabled: false }), {}, "ws", d);
    expect(r.written).toBe(0);
    expect(writes).toHaveLength(0);
  });

  it("test_judge_disabled_records_error_writes_nothing", async () => {
    const { deps: d, writes } = deps();
    const judgeEv = {
      ...evaluatorSchema.parse({ name: "j", kind: "llm_judge", config: { prompt: "rate", model: "m" }, target: "name:child" }),
      id: "e2", createdAt: "x",
    } as EvaluatorRecord;
    const r = await runEvaluator(judgeEv, {}, "ws", d); // judge: null
    expect(writes).toHaveLength(0);
    expect(r.errors[0]!.reason).toMatch(/judge not configured/);
  });

  it("test_judge_error_is_fail_closed_no_verdict", async () => {
    const throwingJudge: JudgeClient = {
      judge: async () => {
        throw new Error("503");
      },
    };
    const { deps: d, writes } = deps({ judge: throwingJudge });
    const judgeEv = {
      ...evaluatorSchema.parse({ name: "j", kind: "llm_judge", config: { prompt: "rate", model: "m" }, target: "name:child" }),
      id: "e2", createdAt: "x",
    } as EvaluatorRecord;
    const r = await runEvaluator(judgeEv, {}, "ws", d);
    expect(writes).toHaveLength(0); // no silent pass
    expect(r.errors).toHaveLength(1);
  });

  it("test_judge_skips_span_with_no_io", async () => {
    // target = root (no I/O) → judge skipped (EC-8)
    const okJudge: JudgeClient = { judge: async () => ({ score: 1 }) };
    const { deps: d, writes } = deps({ judge: okJudge });
    const judgeEv = {
      ...evaluatorSchema.parse({ name: "j", kind: "llm_judge", config: { prompt: "rate", model: "m" }, target: "" }),
      id: "e2", createdAt: "x",
    } as EvaluatorRecord;
    const r = await runEvaluator(judgeEv, {}, "ws", d);
    expect(r.skipped).toBe(1);
    expect(writes).toHaveLength(0);
  });

  it("test_backfill_respects_cap_truncated", async () => {
    const { deps: d } = deps();
    const r = await runEvaluator(rec({}), { traceIds: ["a", "b", "c"], limit: 2 }, "ws", d);
    expect(r.truncated).toBe(true); // 3 ids > cap 2
  });

  it("test_backfill_at_exact_cap_not_truncated", async () => {
    // EC-10: exactly `cap` traces → truncated=false; > cap → true. Covers BOTH the
    // traceIds path and the listTraces path (which now fetches cap+1).
    const { deps: d } = deps();
    // traceIds path: exactly cap
    expect((await runEvaluator(rec({}), { traceIds: ["a", "b"], limit: 2 }, "ws", d)).truncated).toBe(false);
    // listTraces path: stub returns exactly `cap` (2) trace ids
    const listExactly = (n: number) => {
      const traces = Array.from({ length: n }, (_, i) => ({ traceId: `t${i}` }));
      return {
        ...d,
        spanRepo: {
          listTraces: async (opts: { limit?: number }) => ({
            traces: traces.slice(0, opts.limit),
          }),
          getTraceTree: async () => tree(),
        } as unknown as SpanRepository,
      };
    };
    // 2 traces available, cap 2 → fetch 3, get 2 → not truncated
    expect((await runEvaluator(rec({}), { limit: 2 }, "ws", listExactly(2))).truncated).toBe(false);
    // 3 traces available, cap 2 → fetch 3, get 3 → truncated
    expect((await runEvaluator(rec({}), { limit: 2 }, "ws", listExactly(3))).truncated).toBe(true);
  });
});

describe("the judge model on a verdict (#105)", () => {
  const judgeEv = (config: Record<string, unknown>) =>
    ({
      ...evaluatorSchema.parse({ name: "j", kind: "llm_judge", config: { prompt: "rate", model: "m", ...config }, target: "name:child" }),
      id: "e2",
      createdAt: "x",
    }) as EvaluatorRecord;
  const okJudge: JudgeClient = { judge: async () => ({ score: 1, label: "pass" }) };

  it("records the server judge's model, as the server knows it", async () => {
    const judges = new EvaluatorJudges({ policy: { allowedBaseUrls: [] }, keyPolicy: new Map(), defaultModel: "server-model" });
    const { deps: d, writes } = deps({ judge: okJudge, judges });
    await runEvaluator(judgeEv({}), {}, "ws", d);
    expect(writes[0]!.verdict).toMatchObject({ label: "pass", judgeModel: "server-model" });
  });

  it("records no model when the server does not know which one its judge calls, and none for a rule", async () => {
    const llm = deps({ judge: okJudge });
    await runEvaluator(judgeEv({}), {}, "ws", llm.deps);
    expect(llm.writes[0]!.verdict).not.toHaveProperty("judgeModel");

    const rule = deps({ judges: new EvaluatorJudges({ policy: { allowedBaseUrls: [] }, keyPolicy: new Map(), defaultModel: "server-model" }) });
    await runEvaluator(rec({}), {}, "ws", rule.deps);
    expect(rule.writes[0]!.verdict).toEqual({ score: 1, label: "pass" });
  });
});

describe("a judge key another workspace's evaluator names (#104)", () => {
  const KEY_ENV = "LOOPTRACE_JUDGE_KEY_TENANT_A";
  const endpoint = { baseUrl: "https://judge.example/v1", apiKeyEnv: KEY_ENV };
  const REFUSAL = `JUDGE_KEY_NOT_ALLOWED: this workspace may not use the key env ${KEY_ENV}`;
  const judgesFor = (calls: string[]) =>
    new EvaluatorJudges({
      policy: { allowedBaseUrls: ["https://judge.example/v1"] },
      keyPolicy: new Map([[KEY_ENV, new Set(["ws-a"])]]),
      env: { [KEY_ENV]: "tenant-a-key" },
      fetchImpl: (async (_url: string, init: RequestInit) => {
        calls.push(new Headers(init.headers).get("authorization") ?? "");
        return new Response(JSON.stringify({ choices: [{ message: { content: '{"label":"pass","score":1}' } }] }), { status: 200 });
      }) as unknown as typeof fetch,
    });
  const evaluator = (over: Record<string, unknown>) =>
    ({ ...evaluatorSchema.parse({ name: "j", target: "name:child", ...over }), id: "e3", createdAt: "x" }) as EvaluatorRecord;
  const llmJudge = evaluator({ kind: "llm_judge", config: { prompt: "rate", model: "m", endpoint } });
  const llmMetric = evaluator({ kind: "metric", config: { metric: "response_relevancy", model: "m", endpoint } });

  it("fails each span of an llm_judge and of an LLM metric closed for a workspace the key is not listed for, and calls nothing", async () => {
    const calls: string[] = [];
    for (const ev of [llmJudge, llmMetric]) {
      const { deps: d, writes } = deps({ judges: judgesFor(calls) });
      const result = await runEvaluator(ev, {}, "ws-b", d);
      expect(result.errors).toEqual([{ spanId: "c", reason: REFUSAL }]);
      expect(writes).toEqual([]);
    }
    expect(calls).toEqual([]);
  });

  it("scores with the key for the workspace it is listed for", async () => {
    const calls: string[] = [];
    const { deps: d, writes } = deps({ judges: judgesFor(calls) });
    const result = await runEvaluator(llmJudge, {}, "ws-a", d);
    expect(result.errors).toEqual([]);
    expect(writes).toHaveLength(1);
    expect(calls).toEqual(["Bearer tenant-a-key"]);
  });
});

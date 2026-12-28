import { describe, expect, it } from "vitest";

import { runEvaluator, type EngineDeps, type MetricReferenceSource } from "./evaluator-engine.js";
import { evaluatorSchema } from "./evaluator.js";
import type { EvaluatorRecord } from "./evaluator-repository.js";
import type { JudgeClient } from "./llm-judge.js";
import { metricDefinition } from "./metric-catalog.js";
import { promptHash } from "./prompt-hash.js";
import type { SpanRepository, TraceTreeNode } from "../observability/span-repository.js";

function rec(config: Record<string, unknown>, over: Record<string, unknown> = {}): EvaluatorRecord {
  const ev = evaluatorSchema.parse({ name: "tools", kind: "metric", config, ...over });
  return { ...ev, id: "e1", createdAt: "2026-12-28T00:00:00Z" } as EvaluatorRecord;
}

/** A root span that called the tools a, b and c, in that order. */
function tree(): TraceTreeNode {
  const tool = (name: string, start: string) =>
    ({
      spanId: `tool-${name}`,
      traceId: "t1",
      name: `execute_tool ${name}`,
      startTimeUnixNano: start,
      endTimeUnixNano: start,
      attributes: { "gen_ai.operation.name": "execute_tool", "gen_ai.tool.name": name },
      children: [],
    }) as unknown as TraceTreeNode;
  return {
    spanId: "root",
    traceId: "t1",
    name: "agent",
    startTimeUnixNano: "1",
    endTimeUnixNano: "9",
    inputValue: "what is the capital of France",
    outputValue: "Paris",
    children: [tool("a", "2"), tool("b", "3"), tool("c", "4")],
  } as unknown as TraceTreeNode;
}

function deps(references: MetricReferenceSource | undefined, judge: JudgeClient | null = null) {
  const writes: { spanId: string; name: string; verdict: unknown }[] = [];
  const asked: { traceId: string; datasetId: string | undefined }[] = [];
  const evaluatorRepo = {
    writeVerdict: async (_ws: string, span: { spanId: string }, name: string, verdict: unknown) => {
      writes.push({ spanId: span.spanId, name, verdict });
    },
  } as unknown as EngineDeps["evaluatorRepo"];
  const spanRepo = {
    listTraces: async () => ({ traces: [{ traceId: "t1" }] }),
    getTraceTree: async () => tree(),
  } as unknown as SpanRepository;
  const source: MetricReferenceSource | undefined =
    references === undefined
      ? undefined
      : {
          expectedFor: async (_ws, traceId, datasetId) => {
            asked.push({ traceId, datasetId });
            return references.expectedFor(_ws, traceId, datasetId);
          },
        };
  const d: EngineDeps = { evaluatorRepo, spanRepo, judge, backfillMax: 500, ...(source ? { references: source } : {}) };
  return { d, writes, asked };
}

const reference = (expected: unknown): MetricReferenceSource => ({ expectedFor: async () => expected });

describe("running a metric evaluator (#77)", () => {
  it("scores Tool Call F1 on the root span with no judge configured", async () => {
    const { d, writes, asked } = deps(reference({ toolCalls: ["a", "c", "d"] }));
    const result = await runEvaluator(rec({ metric: "tool_call_f1" }), {}, "ws", d);
    expect(result).toMatchObject({ total: 1, written: 1, skipped: 0, errors: [] });
    expect(writes).toHaveLength(1);
    expect(writes[0]!.spanId).toBe("root");
    expect(writes[0]!.name).toBe("tools");
    const verdict = writes[0]!.verdict as { score: number; label: string; promptHash?: string };
    expect(verdict.score).toBeCloseTo(2 / 3, 12);
    expect(verdict.label).toBe("pass");
    expect(verdict.promptHash).toBeUndefined();
    expect(asked).toEqual([{ traceId: "t1", datasetId: undefined }]);
  });

  it("reads the reference from the dataset the evaluator names", async () => {
    const datasetId = "6f1b7a39-2d4e-4c51-9a55-0f2a3b4c5d6e";
    const { d, asked } = deps(reference({ toolCalls: ["a"] }));
    await runEvaluator(rec({ metric: "tool_call_accuracy", datasetId }), {}, "ws", d);
    expect(asked).toEqual([{ traceId: "t1", datasetId }]);
  });

  it("skips a trace that is the source of no dataset item", async () => {
    const { d, writes } = deps(reference(undefined));
    const result = await runEvaluator(rec({ metric: "tool_call_f1" }), {}, "ws", d);
    expect(result).toMatchObject({ written: 0, skipped: 1, errors: [] });
    expect(writes).toEqual([]);
  });

  it("does not ask for a reference when the metric reads none", async () => {
    const judge: JudgeClient = { judge: async () => ({ score: 1 }) };
    const { d, asked, writes } = deps(reference({ reference: "unused" }), judge);
    await runEvaluator(rec({ metric: "response_relevancy" }), {}, "ws", d);
    expect(asked).toEqual([]);
    expect(writes[0]!.verdict).toEqual({ score: 1, label: "pass", promptHash: promptHash(metricDefinition("response_relevancy")!.prompt!) });
  });

  it("fails each span closed when the server has no reference source", async () => {
    const { d, writes } = deps(undefined);
    const result = await runEvaluator(rec({ metric: "exact_match" }), {}, "ws", d);
    expect(result.errors).toEqual([{ spanId: "root", reason: "dataset references are not available on this server" }]);
    expect(writes).toEqual([]);
  });

  it("fails each span closed for a metric version the catalog no longer has", async () => {
    const { d } = deps(reference("Paris"));
    const stored = { ...rec({ metric: "exact_match" }), config: { metric: "exact_match", version: 99 } } as EvaluatorRecord;
    const result = await runEvaluator(stored, {}, "ws", d);
    expect(result.errors).toEqual([{ spanId: "root", reason: "metric exact_match version 99 is not in the catalog, which has version 1" }]);
  });

  it("records the hash of the judge prompt on an llm_judge verdict", async () => {
    const judge: JudgeClient = { judge: async () => ({ label: "pass" }) };
    const { d, writes } = deps(undefined, judge);
    const ev = evaluatorSchema.parse({ name: "j", kind: "llm_judge", config: { prompt: "is it right?", model: "m" } });
    await runEvaluator({ ...ev, id: "e2", createdAt: "2026-12-28T00:00:00Z" } as EvaluatorRecord, {}, "ws", d);
    expect(writes[0]!.verdict).toEqual({ label: "pass", promptHash: promptHash("is it right?") });
  });
});

describe("the metric evaluator definition (#77)", () => {
  it("stores the catalog version when the caller names none", () => {
    const ev = evaluatorSchema.parse({ name: "f1", kind: "metric", config: { metric: "tool_call_f1" } });
    expect(ev.kind === "metric" && ev.config).toEqual({ metric: "tool_call_f1", version: 1 });
  });

  it("refuses an unknown metric, another version, a judge on a deterministic metric and an endpoint with no model", () => {
    const accepted = (config: Record<string, unknown>) =>
      evaluatorSchema.safeParse({ name: "m", kind: "metric", config }).success;
    expect(accepted({ metric: "bertscore" })).toBe(false);
    expect(accepted({ metric: "tool_call_f1", version: 2 })).toBe(false);
    expect(accepted({ metric: "rouge_l", model: "gpt" })).toBe(false);
    expect(accepted({ metric: "faithfulness", endpoint: { baseUrl: "https://judge.example/v1" } })).toBe(false);
    expect(accepted({ metric: "faithfulness", model: "m", endpoint: { baseUrl: "https://judge.example/v1" } })).toBe(true);
    expect(accepted({ metric: "tool_call_f1", threshold: 1.5 })).toBe(false);
    expect(accepted({ metric: "tool_call_f1", datasetId: "not-a-uuid" })).toBe(false);
  });
});

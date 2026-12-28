import { describe, expect, it } from "vitest";

import {
  METRIC_CATALOG,
  METRIC_NAMES,
  evaluateMetric,
  metricCatalogResponseSchema,
  metricCatalogView,
  metricDefinition,
  type MetricDefinition,
} from "./metric-catalog.js";
import { metricInputs, type MetricInputs } from "./metric-inputs.js";
import { promptHash } from "./prompt-hash.js";
import type { JudgeClient } from "./llm-judge.js";
import type { Verdict } from "./evaluator.js";
import type { TraceTreeNode } from "../observability/span-repository.js";

function node(over: Record<string, unknown>, children: TraceTreeNode[] = []): TraceTreeNode {
  return {
    traceId: "t1",
    name: "span",
    startTimeUnixNano: "1",
    endTimeUnixNano: "2",
    ...over,
    children,
  } as unknown as TraceTreeNode;
}

/** A judge that records what it was asked and answers a fixed verdict. */
function recordingJudge(answer: Verdict): { judge: JudgeClient; asked: { prompt: string; io: string }[] } {
  const asked: { prompt: string; io: string }[] = [];
  return {
    asked,
    judge: {
      judge: async (prompt, io) => {
        asked.push({ prompt, io });
        return answer;
      },
    },
  };
}

const LABELS = { threshold: 0.5, passLabel: "pass", failLabel: "fail" };

function def(name: string): MetricDefinition {
  const found = metricDefinition(name);
  if (found === undefined) throw new Error(`no metric ${name}`);
  return found;
}

describe("the built-in metric catalog (#77)", () => {
  it("lists every metric with its method, version and inputs, and the prompt hash of each LLM metric", () => {
    const view = metricCatalogResponseSchema.parse(metricCatalogView());
    expect(view.metrics.map((m) => m.name)).toEqual([...METRIC_NAMES]);
    expect(METRIC_NAMES).toEqual([
      "tool_call_accuracy",
      "tool_call_f1",
      "agent_goal_accuracy",
      "faithfulness",
      "context_precision",
      "context_recall",
      "response_relevancy",
      "exact_match",
      "rouge_l",
      "bleu",
      "chrf",
    ]);
    for (const m of view.metrics) {
      const d = def(m.name);
      expect(m.version).toBeGreaterThanOrEqual(1);
      expect(m.inputs.length).toBeGreaterThan(0);
      if (m.method === "llm") {
        expect(m.promptHash).toBe(promptHash(d.prompt ?? ""));
      } else {
        expect(m.promptHash).toBeUndefined();
      }
    }
    const llm = view.metrics.filter((m) => m.method === "llm").map((m) => m.name);
    expect(llm).toEqual(["agent_goal_accuracy", "faithfulness", "context_precision", "context_recall", "response_relevancy"]);
  });

  it("every LLM metric has a prompt of its own", () => {
    const prompts = METRIC_CATALOG.filter((d) => d.method === "llm").map((d) => d.prompt);
    expect(new Set(prompts).size).toBe(prompts.length);
  });
});

describe("metric inputs read from the trace (#77)", () => {
  const tree = (): TraceTreeNode =>
    node({ spanId: "root", inputValue: "Book me a hotel in Paris", outputValue: "Booked Hotel Lutetia" }, [
      // Out of order on purpose: the calls are read in start time order.
      node({ spanId: "t2", startTimeUnixNano: "30", toolName: "book", attributes: { "gen_ai.tool.call.arguments": '{"hotel":"lutetia"}' } }),
      node({ spanId: "t1", startTimeUnixNano: "20", attributes: { "gen_ai.operation.name": "execute_tool", "gen_ai.tool.name": "search" }, inputValue: "not json" }),
      node(
        {
          spanId: "r1",
          startTimeUnixNano: "10",
          attributes: {
            "gen_ai.operation.name": "retrieve",
            "retrieval.documents.1.document.content": "Lutetia is in Saint-Germain.",
            "retrieval.documents.0.document.content": "Paris hotels list.",
          },
          outputValue: "ignored when documents are present",
        },
        [node({ spanId: "r2", startTimeUnixNano: "15", attributes: { "gen_ai.operation.name": "search" }, outputValue: "A search result." })],
      ),
    ]);

  it("takes the question and answer from the target span and the calls and contexts from its subtree", () => {
    const read = metricInputs(tree(), { reference: "A hotel in Paris is booked", toolCalls: ["search", { name: "book", arguments: { hotel: "lutetia" } }] });
    expect(read).toEqual({
      inputs: {
        question: "Book me a hotel in Paris",
        answer: "Booked Hotel Lutetia",
        contexts: ["Paris hotels list.", "Lutetia is in Saint-Germain.", "A search result."],
        toolCalls: [{ name: "search", arguments: "not json" }, { name: "book", arguments: { hotel: "lutetia" } }],
        reference: { text: "A hotel in Paris is booked", toolCalls: [{ name: "search" }, { name: "book", arguments: { hotel: "lutetia" } }] },
      },
    });
  });

  it("reads a string expected as the reference text, and no expected as no reference", () => {
    const one = metricInputs(node({ spanId: "root", outputValue: "x" }), "Paris");
    expect("inputs" in one && one.inputs.reference).toEqual({ text: "Paris" });
    const none = metricInputs(node({ spanId: "root", outputValue: "x" }), undefined);
    expect("inputs" in none && none.inputs.reference).toBeUndefined();
  });

  it("refuses an expected whose toolCalls is not a list of names or calls", () => {
    expect(metricInputs(node({ spanId: "root" }), { toolCalls: "search" })).toEqual({
      error: "expected.toolCalls must be a list of tool names or {name, arguments} objects",
    });
    expect(metricInputs(node({ spanId: "root" }), { toolCalls: [{ arguments: {} }] })).toEqual({
      error: "expected.toolCalls must be a list of tool names or {name, arguments} objects",
    });
  });
});

describe("scoring a metric (#77)", () => {
  const base: MetricInputs = { contexts: [], toolCalls: [] };

  it("scores Tool Call F1 with no judge, and labels it by the threshold", async () => {
    const inputs: MetricInputs = {
      ...base,
      toolCalls: [{ name: "a" }, { name: "b" }, { name: "c" }],
      reference: { toolCalls: [{ name: "a" }, { name: "c" }, { name: "d" }] },
    };
    const out = await evaluateMetric(def("tool_call_f1"), inputs, { judge: null, ...LABELS });
    expect(out.kind).toBe("verdict");
    if (out.kind !== "verdict") return;
    expect(out.verdict.score).toBeCloseTo(2 / 3, 12);
    expect(out.verdict.label).toBe("pass");
    expect(out.verdict.promptHash).toBeUndefined();
    const strict = await evaluateMetric(def("tool_call_f1"), inputs, { judge: null, ...LABELS, threshold: 0.9 });
    expect(strict.kind === "verdict" && strict.verdict.label).toBe("fail");
  });

  it("skips a trace whose reference is missing, naming what is missing", async () => {
    const out = await evaluateMetric(def("exact_match"), { ...base, answer: "Paris" }, { judge: null, ...LABELS });
    expect(out).toEqual({ kind: "skipped", reason: "exact_match needs reference, which this trace does not have" });
  });

  it("sends an LLM metric's own prompt and its inputs to the judge, and records the prompt hash", async () => {
    const { judge, asked } = recordingJudge({ score: 0.25, explanation: "one claim of four is supported" });
    const inputs: MetricInputs = { ...base, question: "Where?", answer: "In Paris.", contexts: ["Paris is in France."] };
    const d = def("faithfulness");
    const out = await evaluateMetric(d, inputs, { judge, ...LABELS });
    expect(asked).toHaveLength(1);
    expect(asked[0]!.prompt).toBe(d.prompt);
    expect(asked[0]!.io).toContain("In Paris.");
    expect(asked[0]!.io).toContain("[1] Paris is in France.");
    expect(out).toEqual({
      kind: "verdict",
      verdict: { score: 0.25, label: "fail", explanation: "one claim of four is supported", promptHash: promptHash(d.prompt ?? "") },
    });
  });

  it("records another hash when the metric's prompt changes", async () => {
    const { judge } = recordingJudge({ score: 1 });
    const inputs: MetricInputs = { ...base, question: "Where?", answer: "In Paris." };
    const d = def("response_relevancy");
    const changed: MetricDefinition = { ...d, prompt: `${d.prompt ?? ""}\nBe strict.` };
    const before = await evaluateMetric(d, inputs, { judge, ...LABELS });
    const after = await evaluateMetric(changed, inputs, { judge, ...LABELS });
    const hashOf = (o: typeof before) => (o.kind === "verdict" ? o.verdict.promptHash : undefined);
    expect(hashOf(before)).toBe(promptHash(d.prompt ?? ""));
    expect(hashOf(after)).toBe(promptHash(changed.prompt ?? ""));
    expect(hashOf(after)).not.toBe(hashOf(before));
  });

  it("keeps a judge's abstention as an abstention, with no score", async () => {
    const { judge } = recordingJudge({ label: "abstain", explanation: "the contexts are empty of facts" });
    const out = await evaluateMetric(
      def("context_recall"),
      { ...base, contexts: ["?"], reference: { text: "Paris" } },
      { judge, ...LABELS },
    );
    expect(out.kind === "verdict" && out.verdict).toEqual({
      label: "abstain",
      explanation: "the contexts are empty of facts",
      promptHash: promptHash(def("context_recall").prompt ?? ""),
    });
  });

  it("fails an LLM metric closed when there is no judge, and says why", async () => {
    const out = await evaluateMetric(def("response_relevancy"), { ...base, question: "q", answer: "a" }, { judge: "judge not configured", ...LABELS });
    expect(out).toEqual({ kind: "error", reason: "judge not configured" });
  });
});

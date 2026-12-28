/**
 * The built-in metric catalog (#77): named metrics an evaluator can use instead of a prompt of its
 * own. Agent metrics read the tool spans, RAG metrics the retrieval spans and the answer, and the
 * comparisons read the answer and a reference; `metric-inputs.ts` says which attribute each input
 * comes from.
 *
 * A deterministic metric is computed here with no model call. An LLM metric sends its own prompt
 * and the inputs it declares to the evaluator's judge; the hash of that prompt goes on every
 * verdict, the judge may abstain (#74), and the evaluator calibrates like any other.
 *
 * Every metric has a version. A change to what a metric computes, or to its prompt, is a new
 * version, and an evaluator keeps the version it was saved with: a stored version the catalog no
 * longer has fails each span closed instead of being scored by different instructions.
 *
 * Imports only leaves and types: `evaluator.ts` reads this module for the evaluator schema.
 */
import { z } from "zod";

import { ABSTAIN_LABEL, type JudgeClient, type Verdict } from "./verdict.js";
import { judgeEndpointSchema } from "./judge-endpoint-schema.js";
import { bleu, chrf, exactMatch, rougeL } from "./metric-text.js";
import { toolCallAccuracy, toolCallF1, type ToolCall } from "./metric-tools.js";
import { promptHash } from "./prompt-hash.js";

export const METRIC_NAMES = [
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
] as const;
export type MetricName = (typeof METRIC_NAMES)[number];

export const METRIC_CATEGORIES = ["agent", "rag", "comparison"] as const;
export const METRIC_METHODS = ["deterministic", "llm"] as const;

/** The names of what a metric reads. */
export const METRIC_INPUT_NAMES = ["question", "answer", "contexts", "tool_calls", "reference", "reference_tool_calls"] as const;
export type MetricInputName = (typeof METRIC_INPUT_NAMES)[number];

/** The reference a dataset item's `expected` gives a metric. */
export interface MetricReference {
  text?: string;
  toolCalls?: ToolCall[];
}

/** What a metric can read for one target span; `metric-inputs.ts` takes it from the trace. */
export interface MetricInputs {
  question?: string;
  answer?: string;
  contexts: string[];
  toolCalls: ToolCall[];
  reference?: MetricReference;
}

/** Where each input comes from, as the catalog tells a caller. */
const INPUT_SOURCES: Record<MetricInputName, string> = {
  question: "input.value of the target span",
  answer: "output.value of the target span",
  contexts:
    "retrieval spans under the target (gen_ai.operation.name retrieve or search): retrieval.documents.<i>.document.content, or output.value",
  tool_calls:
    "tool spans under the target (gen_ai.operation.name execute_tool): gen_ai.tool.name and gen_ai.tool.call.arguments, in start time order",
  reference: "expected of the dataset item whose source is the trace: the string itself, or its reference field",
  reference_tool_calls: "expected.toolCalls of the dataset item whose source is the trace: tool names or {name, arguments} objects",
};

/** A score at or above it gets the pass label, unless the evaluator sets its own. */
export const DEFAULT_METRIC_THRESHOLD = 0.5;

export interface MetricInputSpec {
  name: MetricInputName;
  required: boolean;
}

export interface MetricDefinition {
  name: MetricName;
  version: number;
  category: (typeof METRIC_CATEGORIES)[number];
  method: (typeof METRIC_METHODS)[number];
  description: string;
  inputs: readonly MetricInputSpec[];
  /** The system prompt of an LLM metric. Part of its version: changing it is a new version. */
  prompt?: string;
}

/** How every LLM metric answers, so the judge's reply parses as any other verdict. */
const REPLY_FORMAT = [
  'Reply with one JSON object and nothing else: {"score": <a number from 0 to 1>, "explanation": "<one sentence>"}.',
  'If what you were given is not enough to judge, reply {"label": "abstain", "explanation": "<what is missing>"} instead, with no score.',
].join("\n");

const llmPrompt = (...lines: string[]): string => [...lines, "", REPLY_FORMAT].join("\n");

const need = (name: MetricInputName): MetricInputSpec => ({ name, required: true });
const may = (name: MetricInputName): MetricInputSpec => ({ name, required: false });

export const METRIC_CATALOG: readonly MetricDefinition[] = [
  {
    name: "tool_call_accuracy",
    version: 1,
    category: "agent",
    method: "deterministic",
    description:
      "Share of the reference tool calls the agent made in the reference order (longest common subsequence over the reference length). A reference call with arguments matches only the same arguments.",
    inputs: [need("tool_calls"), need("reference_tool_calls")],
  },
  {
    name: "tool_call_f1",
    version: 1,
    category: "agent",
    method: "deterministic",
    description:
      "F1 of the tool calls made against the reference calls, order ignored, each call paired once. A reference call with arguments matches only the same arguments.",
    inputs: [need("tool_calls"), need("reference_tool_calls")],
  },
  {
    name: "agent_goal_accuracy",
    version: 1,
    category: "agent",
    method: "llm",
    description: "Whether the agent's outcome reaches the goal its reference outcome describes, judged by a model.",
    inputs: [may("question"), need("answer"), may("tool_calls"), need("reference")],
    prompt: llmPrompt(
      "You judge whether an AI agent reached the goal of its task.",
      "The question is what the user asked for, the answer is what the agent ended with, the tool calls are what it did on the way, and the reference describes an outcome that reaches the goal.",
      "Score 1 when the agent's outcome reaches the goal the reference describes, and 0 when it does not.",
      "Score between 0 and 1 only when the goal has separate parts and some of them were reached: the score is the share of parts reached.",
      "Judge the outcome, not the wording: an outcome that reaches the goal in other words scores 1.",
    ),
  },
  {
    name: "faithfulness",
    version: 1,
    category: "rag",
    method: "llm",
    description: "Share of the answer's factual claims that the retrieved contexts support, judged by a model.",
    inputs: [may("question"), need("answer"), need("contexts")],
    prompt: llmPrompt(
      "You judge whether an answer is faithful to the retrieved contexts it was written from.",
      "Split the answer into its factual claims. A claim is supported when the contexts state it or it follows from them directly; what you know from elsewhere does not support a claim.",
      "The score is the number of supported claims divided by the number of claims. An answer with no factual claim scores 1.",
    ),
  },
  {
    name: "context_precision",
    version: 1,
    category: "rag",
    method: "llm",
    description:
      "Average precision of the retrieved contexts in their order, a context counting as relevant when it helps reach the reference answer, judged by a model.",
    inputs: [need("question"), need("contexts"), need("reference")],
    prompt: llmPrompt(
      "You judge how precisely a retriever ranked what answers a question.",
      "For each retrieved context, in the order given, decide whether it helps reach the reference answer: rel_k is 1 when context k helps and 0 when it does not.",
      "Let precision@k be the share of helpful contexts among the first k. The score is the sum of precision@k * rel_k over every k, divided by the number of helpful contexts, and 0 when none helps.",
      "Helpful contexts ranked first score higher than the same contexts ranked last.",
    ),
  },
  {
    name: "context_recall",
    version: 1,
    category: "rag",
    method: "llm",
    description: "Share of the reference answer's statements that the retrieved contexts hold, judged by a model.",
    inputs: [may("question"), need("contexts"), need("reference")],
    prompt: llmPrompt(
      "You judge whether the retrieved contexts hold what the reference answer says.",
      "Split the reference into its statements. A statement is attributable when the contexts state it or it follows from them directly.",
      "The score is the number of attributable statements divided by the number of statements.",
    ),
  },
  {
    name: "response_relevancy",
    version: 1,
    category: "rag",
    method: "llm",
    description: "Whether the answer addresses the question that was asked, true or not, judged by a model.",
    inputs: [need("question"), need("answer")],
    prompt: llmPrompt(
      "You judge whether an answer addresses the question that was asked. Do not judge whether it is true.",
      "Score 1 for an answer that addresses the whole question directly.",
      "Score lower for an answer that is partial, evasive, padded with content the question did not ask for, or that answers another question, and 0 for one that does not address the question at all.",
    ),
  },
  {
    name: "exact_match",
    version: 1,
    category: "comparison",
    method: "deterministic",
    description: "1 when the answer is the reference text, surrounding whitespace aside and case counting; 0 otherwise.",
    inputs: [need("answer"), need("reference")],
  },
  {
    name: "rouge_l",
    version: 1,
    category: "comparison",
    method: "deterministic",
    description: "ROUGE-L F1: the longest common subsequence of lowercased word tokens of the answer and the reference.",
    inputs: [need("answer"), need("reference")],
  },
  {
    name: "bleu",
    version: 1,
    category: "comparison",
    method: "deterministic",
    description:
      "Sentence BLEU-4 of the answer against the reference over lowercased word tokens, with the brevity penalty, effective order and exponential smoothing.",
    inputs: [need("answer"), need("reference")],
  },
  {
    name: "chrf",
    version: 1,
    category: "comparison",
    method: "deterministic",
    description: "chrF: F2 of character 1- to 6-gram precision and recall of the answer against the reference, whitespace removed.",
    inputs: [need("answer"), need("reference")],
  },
];

const BY_NAME = new Map<string, MetricDefinition>(METRIC_CATALOG.map((d) => [d.name, d]));

/** The current definition of a metric, or undefined for a name the catalog does not have. */
export function metricDefinition(name: string): MetricDefinition | undefined {
  return BY_NAME.get(name);
}

/** Whether a metric reads a dataset item's `expected`. */
export function readsReference(def: MetricDefinition): boolean {
  return def.inputs.some((i) => i.name === "reference" || i.name === "reference_tool_calls");
}

/** One metric as `GET /v1/metrics/catalog` lists it. */
export const metricCatalogEntrySchema = z
  .object({
    name: z.enum(METRIC_NAMES),
    version: z.number().int().positive(),
    category: z.enum(METRIC_CATEGORIES),
    method: z.enum(METRIC_METHODS),
    description: z.string(),
    inputs: z.array(
      z
        .object({
          name: z.enum(METRIC_INPUT_NAMES),
          required: z.boolean(),
          source: z.string().describe("Where the input is read from."),
        })
        .strict(),
    ),
    /** `sha256:<hex>` of an LLM metric's prompt, the hash its verdicts record. */
    promptHash: z.string().optional(),
  })
  .strict();

export const metricCatalogResponseSchema = z.object({ metrics: z.array(metricCatalogEntrySchema) }).strict();
export type MetricCatalogResponse = z.infer<typeof metricCatalogResponseSchema>;

/** The catalog as `GET /v1/metrics/catalog` answers it. */
export function metricCatalogView(): MetricCatalogResponse {
  return {
    metrics: METRIC_CATALOG.map((d) => ({
      name: d.name,
      version: d.version,
      category: d.category,
      method: d.method,
      description: d.description,
      inputs: d.inputs.map((i) => ({ name: i.name, required: i.required, source: INPUT_SOURCES[i.name] })),
      ...(d.prompt !== undefined ? { promptHash: promptHash(d.prompt) } : {}),
    })),
  };
}

/**
 * The `config` of a `metric` evaluator. `version` defaults to the catalog's and may only name it;
 * `threshold` is the score from which the verdict gets the pass label; `datasetId` limits where the
 * reference is read from. `model` and `endpoint` name the judge of an LLM metric, as for an
 * `llm_judge`, and a deterministic metric takes neither.
 */
export const metricConfigSchema = z
  .object({
    metric: z.enum(METRIC_NAMES),
    version: z.number().int().positive().optional(),
    threshold: z.number().min(0).max(1).optional(),
    datasetId: z.string().uuid().optional(),
    model: z.string().min(1).optional(),
    endpoint: judgeEndpointSchema.optional(),
  })
  .strict()
  .superRefine((c, ctx) => {
    const def = metricDefinition(c.metric);
    if (def === undefined) return; // the enum above already refused it
    if (c.version !== undefined && c.version !== def.version) {
      ctx.addIssue({ code: z.ZodIssueCode.custom, path: ["version"], message: `the catalog has ${c.metric} version ${def.version}` });
    }
    if (def.method === "deterministic") {
      for (const key of ["model", "endpoint"] as const) {
        if (c[key] !== undefined) {
          ctx.addIssue({ code: z.ZodIssueCode.custom, path: [key], message: `${c.metric} calls no model` });
        }
      }
    }
    if (c.endpoint !== undefined && c.model === undefined) {
      ctx.addIssue({ code: z.ZodIssueCode.custom, path: ["model"], message: "an endpoint needs the model to send it" });
    }
  })
  .transform((c) => ({ ...c, version: c.version ?? metricDefinition(c.metric)!.version }));

export type MetricConfig = z.output<typeof metricConfigSchema>;

/** A stored `metric` config, as the API returns it. Any version parses, so an old evaluator still lists. */
export const metricRecordConfigSchema = z
  .object({
    metric: z.string(),
    version: z.number().int().positive(),
    threshold: z.number().min(0).max(1).optional(),
    datasetId: z.string().optional(),
    model: z.string().optional(),
    endpoint: judgeEndpointSchema.optional(),
  })
  .strict();

/** What scoring one span needs beyond its inputs. */
export interface MetricScoring {
  /** The judge of an LLM metric, the reason there is none, or null for no judge at all. */
  judge: JudgeClient | string | null;
  threshold: number;
  passLabel: string;
  failLabel: string;
}

export type MetricOutcome =
  | { kind: "verdict"; verdict: Verdict }
  | { kind: "skipped"; reason: string }
  | { kind: "error"; reason: string };

function missingInputs(def: MetricDefinition, inputs: MetricInputs): MetricInputName[] {
  const has: Record<MetricInputName, boolean> = {
    question: inputs.question !== undefined,
    answer: inputs.answer !== undefined,
    contexts: inputs.contexts.length > 0,
    // No tool call is a call list too: an agent that called nothing is scored, not skipped.
    tool_calls: true,
    reference: inputs.reference?.text !== undefined,
    reference_tool_calls: inputs.reference?.toolCalls !== undefined,
  };
  return def.inputs.filter((i) => i.required && !has[i.name]).map((i) => i.name);
}

function deterministicScore(name: MetricName, inputs: MetricInputs): number {
  const answer = inputs.answer ?? "";
  const reference = inputs.reference?.text ?? "";
  const referenceCalls = inputs.reference?.toolCalls ?? [];
  switch (name) {
    case "tool_call_accuracy":
      return toolCallAccuracy(inputs.toolCalls, referenceCalls);
    case "tool_call_f1":
      return toolCallF1(inputs.toolCalls, referenceCalls);
    case "exact_match":
      return exactMatch(answer, reference);
    case "rouge_l":
      return rougeL(answer, reference);
    case "bleu":
      return bleu(answer, reference);
    case "chrf":
      return chrf(answer, reference);
    default:
      throw new Error(`metric ${name} is not deterministic`);
  }
}

/** The text an LLM metric's judge reads: each input the metric declares, in a fixed order. */
export function metricJudgeInput(def: MetricDefinition, inputs: MetricInputs): string {
  const declared = new Set(def.inputs.map((i) => i.name));
  const sections: string[] = [];
  if (declared.has("question") && inputs.question !== undefined) sections.push(`Question:\n${inputs.question}`);
  if (declared.has("answer") && inputs.answer !== undefined) sections.push(`Answer:\n${inputs.answer}`);
  if (declared.has("contexts") && inputs.contexts.length > 0) {
    sections.push(`Retrieved contexts:\n${inputs.contexts.map((c, i) => `[${i + 1}] ${c}`).join("\n")}`);
  }
  if (declared.has("tool_calls")) {
    const calls = inputs.toolCalls.map(
      (c, i) => `${i + 1}. ${c.name}${c.arguments !== undefined ? ` ${JSON.stringify(c.arguments)}` : ""}`,
    );
    sections.push(`Tool calls:\n${calls.length > 0 ? calls.join("\n") : "(none)"}`);
  }
  if (declared.has("reference") && inputs.reference?.text !== undefined) sections.push(`Reference:\n${inputs.reference.text}`);
  return sections.join("\n\n");
}

const labelled = (score: number, s: MetricScoring): string => (score >= s.threshold ? s.passLabel : s.failLabel);

/** Score one target span with a metric. Never throws for a judge failure: it is an `error` outcome. */
export async function evaluateMetric(def: MetricDefinition, inputs: MetricInputs, scoring: MetricScoring): Promise<MetricOutcome> {
  const missing = missingInputs(def, inputs);
  if (missing.length > 0) {
    return { kind: "skipped", reason: `${def.name} needs ${missing.join(", ")}, which this trace does not have` };
  }
  if (def.method === "deterministic") {
    const score = deterministicScore(def.name, inputs);
    return { kind: "verdict", verdict: { score, label: labelled(score, scoring) } };
  }
  const prompt = def.prompt ?? "";
  if (scoring.judge === null) return { kind: "error", reason: "judge not configured" };
  if (typeof scoring.judge === "string") return { kind: "error", reason: scoring.judge };
  let answer: Verdict;
  try {
    answer = await scoring.judge.judge(prompt, metricJudgeInput(def, inputs));
  } catch (err) {
    return { kind: "error", reason: err instanceof Error ? err.message : String(err) };
  }
  const hash = promptHash(prompt);
  const explanation = answer.explanation !== undefined ? { explanation: answer.explanation } : {};
  if (answer.label === ABSTAIN_LABEL) return { kind: "verdict", verdict: { label: ABSTAIN_LABEL, ...explanation, promptHash: hash } };
  if (answer.score !== undefined) {
    return { kind: "verdict", verdict: { score: answer.score, label: labelled(answer.score, scoring), ...explanation, promptHash: hash } };
  }
  return { kind: "verdict", verdict: { ...(answer.label !== undefined ? { label: answer.label } : {}), ...explanation, promptHash: hash } };
}

/**
 * What a built-in metric reads (#77), taken from the spans LoopTrace already stores and from the
 * `expected` of a dataset item. Pure: the engine loads the trace and the item, this module reads
 * them.
 *
 * From the target span (the trace's root unless the evaluator's `target` picks others):
 *  - `question`: its `input.value`.
 *  - `answer`: its `output.value`.
 *
 * From the target span's subtree, in start time order:
 *  - `tool_calls`: every tool span (`gen_ai.operation.name` = `execute_tool`, or a
 *    `gen_ai.tool.name`), named by `gen_ai.tool.name`, with `gen_ai.tool.call.arguments` (or the
 *    span's `input.value`) as its arguments, parsed as JSON when it is JSON.
 *  - `contexts`: every retrieval span (`gen_ai.operation.name` = `retrieve` or `search`). Each one
 *    gives the OpenInference `retrieval.documents.<i>.document.content` attributes in index order,
 *    or its `output.value` as a single context when it has none.
 *
 * From the dataset item whose source is the trace:
 *  - `reference`: `expected` itself when it is a string, else `expected.reference`.
 *  - `reference_tool_calls`: `expected.toolCalls`, a list of tool names or `{name, arguments}`.
 */
import { deriveKind } from "./evaluator.js";
import type { MetricInputs, MetricReference } from "./metric-catalog.js";
import type { ToolCall } from "./metric-tools.js";

export type { MetricInputs, MetricReference };
import type { Span } from "../observability/span.js";
import type { TraceTreeNode } from "../observability/span-repository.js";

const DOCUMENT_CONTENT = /^retrieval\.documents\.(\d+)\.document\.content$/;
const BAD_TOOL_CALLS = "expected.toolCalls must be a list of tool names or {name, arguments} objects";

/** Every span of the subtree, the target first, then by start time (span id breaks a tie). */
function subtreeSpans(target: TraceTreeNode): Span[] {
  const out: Span[] = [];
  const walk = (node: TraceTreeNode): void => {
    const { children, ...span } = node;
    out.push(span as Span);
    for (const child of children) walk(child);
  };
  for (const child of target.children) walk(child);
  out.sort((a, b) => {
    const sa = BigInt(a.startTimeUnixNano);
    const sb = BigInt(b.startTimeUnixNano);
    if (sa !== sb) return sa < sb ? -1 : 1;
    return a.spanId < b.spanId ? -1 : a.spanId > b.spanId ? 1 : 0;
  });
  return out;
}

function parsedArguments(raw: unknown): unknown {
  if (typeof raw !== "string") return raw;
  try {
    return JSON.parse(raw) as unknown;
  } catch {
    return raw;
  }
}

function toolCallOf(span: Span): ToolCall | null {
  const attrs = span.attributes ?? {};
  const attrName = attrs["gen_ai.tool.name"];
  const name = span.toolName ?? (typeof attrName === "string" ? attrName.trim() : undefined);
  if (name === undefined || name === "") return null;
  const rawArgs = attrs["gen_ai.tool.call.arguments"] ?? span.inputValue;
  return rawArgs === undefined ? { name } : { name, arguments: parsedArguments(rawArgs) };
}

function contextsOf(span: Span): string[] {
  const documents: { index: number; content: string }[] = [];
  for (const [key, value] of Object.entries(span.attributes ?? {})) {
    const m = DOCUMENT_CONTENT.exec(key);
    if (m && typeof value === "string" && value.trim() !== "") documents.push({ index: Number(m[1]), content: value });
  }
  if (documents.length > 0) return documents.sort((a, b) => a.index - b.index).map((d) => d.content);
  return span.outputValue !== undefined && span.outputValue.trim() !== "" ? [span.outputValue] : [];
}

function referenceToolCalls(raw: unknown): ToolCall[] | null {
  if (!Array.isArray(raw)) return null;
  const calls: ToolCall[] = [];
  for (const entry of raw) {
    if (typeof entry === "string" && entry.trim() !== "") {
      calls.push({ name: entry.trim() });
      continue;
    }
    if (entry === null || typeof entry !== "object") return null;
    const { name, arguments: args } = entry as { name?: unknown; arguments?: unknown };
    if (typeof name !== "string" || name.trim() === "") return null;
    calls.push(args === undefined ? { name: name.trim() } : { name: name.trim(), arguments: args });
  }
  return calls;
}

/** The reference a dataset item's `expected` gives, or an error for a `toolCalls` that is not a call list. */
function referenceOf(expected: unknown): { reference?: MetricReference } | { error: string } {
  if (expected === undefined || expected === null) return {};
  if (typeof expected === "string") return { reference: { text: expected } };
  if (typeof expected !== "object" || Array.isArray(expected)) return { reference: {} };
  const { reference, toolCalls } = expected as { reference?: unknown; toolCalls?: unknown };
  const out: MetricReference = {};
  if (typeof reference === "string") out.text = reference;
  if (toolCalls !== undefined) {
    const calls = referenceToolCalls(toolCalls);
    if (calls === null) return { error: BAD_TOOL_CALLS };
    out.toolCalls = calls;
  }
  return { reference: out };
}

/** What every metric can read for one target span, or why the item's `expected` cannot be read. */
export function metricInputs(target: TraceTreeNode, expected: unknown): { inputs: MetricInputs } | { error: string } {
  const ref = referenceOf(expected);
  if ("error" in ref) return ref;
  const toolCalls: ToolCall[] = [];
  const contexts: string[] = [];
  for (const span of subtreeSpans(target)) {
    const kind = deriveKind(span);
    if (kind === "tool") {
      const call = toolCallOf(span);
      if (call !== null) toolCalls.push(call);
    } else if (kind === "retriever") {
      contexts.push(...contextsOf(span));
    }
  }
  const inputs: MetricInputs = { contexts, toolCalls };
  if (target.inputValue !== undefined && target.inputValue.trim() !== "") inputs.question = target.inputValue;
  if (target.outputValue !== undefined && target.outputValue.trim() !== "") inputs.answer = target.outputValue;
  if (ref.reference !== undefined) inputs.reference = ref.reference;
  return { inputs };
}

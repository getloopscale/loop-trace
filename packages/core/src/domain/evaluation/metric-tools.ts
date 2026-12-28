/**
 * Tool call metrics (#77): the calls an agent made against the calls a reference lists. Pure.
 *
 * A call matches a reference call with the same name. When the reference call gives `arguments`,
 * the call must carry the same arguments too, compared as JSON with object keys in any order; a
 * reference call without `arguments` matches on the name alone.
 *
 * No calls against an empty reference scores 1; one empty side against the other scores 0.
 */

/** One tool call, as read from an `execute_tool` span or written in a reference. */
export interface ToolCall {
  name: string;
  arguments?: unknown;
}

/** JSON with object keys sorted, so `{a, b}` and `{b, a}` compare equal. */
function canonical(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonical).join(",")}]`;
  if (value !== null && typeof value === "object") {
    const entries = Object.entries(value as Record<string, unknown>)
      .filter(([, v]) => v !== undefined)
      .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
    return `{${entries.map(([k, v]) => `${JSON.stringify(k)}:${canonical(v)}`).join(",")}}`;
  }
  return JSON.stringify(value) ?? "null";
}

/** Whether a call the agent made matches a reference call. */
export function callMatches(call: ToolCall, reference: ToolCall): boolean {
  if (call.name !== reference.name) return false;
  if (reference.arguments === undefined) return true;
  return canonical(call.arguments) === canonical(reference.arguments);
}

function emptySide(calls: readonly ToolCall[], reference: readonly ToolCall[]): number | null {
  if (calls.length === 0 && reference.length === 0) return 1;
  if (calls.length === 0 || reference.length === 0) return 0;
  return null;
}

/**
 * How many calls pair with a reference call, each call and each reference call used once. The
 * reference calls that name arguments pair first: a call they match also matches any name-only
 * reference call of the same tool, never the other way round, so this order never loses a pair.
 */
function matchedCount(calls: readonly ToolCall[], reference: readonly ToolCall[]): number {
  const used = new Array<boolean>(calls.length).fill(false);
  const ordered = [...reference.filter((r) => r.arguments !== undefined), ...reference.filter((r) => r.arguments === undefined)];
  let matched = 0;
  for (const ref of ordered) {
    const i = calls.findIndex((call, k) => !used[k] && callMatches(call, ref));
    if (i >= 0) {
      used[i] = true;
      matched += 1;
    }
  }
  return matched;
}

/** Tool Call F1: the harmonic mean of the share of calls that were expected and the share of expected calls made. */
export function toolCallF1(calls: readonly ToolCall[], reference: readonly ToolCall[]): number {
  const empty = emptySide(calls, reference);
  if (empty !== null) return empty;
  const matched = matchedCount(calls, reference);
  if (matched === 0) return 0;
  const precision = matched / calls.length;
  const recall = matched / reference.length;
  return (2 * precision * recall) / (precision + recall);
}

/**
 * Tool Call Accuracy: the share of reference calls made in the reference order, that is the
 * longest common subsequence of the two call lists over the reference length. A call the reference
 * does not list costs nothing here; Tool Call F1 is the metric that counts it.
 */
export function toolCallAccuracy(calls: readonly ToolCall[], reference: readonly ToolCall[]): number {
  const empty = emptySide(calls, reference);
  if (empty !== null) return empty;
  let prev = new Array<number>(reference.length + 1).fill(0);
  for (const call of calls) {
    const row = new Array<number>(reference.length + 1).fill(0);
    for (let j = 0; j < reference.length; j += 1) {
      row[j + 1] = callMatches(call, reference[j]!) ? prev[j]! + 1 : Math.max(prev[j + 1]!, row[j]!);
    }
    prev = row;
  }
  return prev[reference.length]! / reference.length;
}

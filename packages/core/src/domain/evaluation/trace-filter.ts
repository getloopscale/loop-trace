import { z } from "zod";

import type { Span } from "../observability/span.js";

/**
 * M134 T2.2 — the predicate that decides WHICH TRACES an evaluator judges: the
 * traces its automatic evaluation queues, and the traces a run over it scores (#123).
 *
 * Not to be confused with an evaluator's `target`, which selects WHICH SPANS
 * INSIDE a trace get scored. They are orthogonal and deliberately share no code
 * path: `target` narrows work within a trace the evaluator already owns;
 * `filter` decides whether the evaluator owns the trace at all.
 *
 * looptrace evaluates this in memory against the spans it just saved. The
 * references had to re-fetch the entity and, for anything outside a small
 * column allowlist, fall back to an analytical query per config per trace —
 * the dominant cost of job creation there. Here the common case costs nothing.
 *
 * A filter holds two kinds of clause. A column clause (`{column, op, value}`) is decided here, in
 * memory, by `matchesFilter`. A span attribute clause (`{attribute, op, value}`, #123) is the
 * clause a monitor filter takes (#115) and is decided in SQL by the one fragment monitors use
 * (`traceSatisfiesFilterSql`), over every stored span of the trace, so an evaluator and a monitor
 * never disagree on which traces carry `agent.version = v2`. Only a filter with an attribute
 * clause pays for that query; `splitFilter` tells the two kinds apart.
 */

/** The most clauses a monitor filter may hold, and the most values one `anyOf` clause may list. */
export const MAX_MONITOR_FILTER_CLAUSES = 10;
export const MAX_MONITOR_FILTER_VALUES = 50;

/** A span attribute key as OpenTelemetry names them: `agent.version`, `gen_ai.request.model`. */
const attributeKey = z
  .string()
  .regex(/^[A-Za-z0-9_.:-]{1,128}$/, "attribute must be 1 to 128 characters of [A-Za-z0-9_.:-]");
const attributeValue = z.string().max(1024);

/**
 * One span attribute clause, of a monitor filter or of an evaluator filter. A trace satisfies it
 * when some span of the trace, in the same workspace, carries the attribute with the value (`eq`)
 * or with one of the values (`anyOf`). Values are compared as text, as `attributes ->> key` reads
 * them.
 */
export const monitorFilterClauseSchema = z.discriminatedUnion("op", [
  z.object({ attribute: attributeKey, op: z.literal("eq"), value: attributeValue }).strict(),
  z
    .object({
      attribute: attributeKey,
      op: z.literal("anyOf"),
      value: z.array(attributeValue).min(1).max(MAX_MONITOR_FILTER_VALUES),
    })
    .strict(),
]);

export type MonitorFilterClause = z.infer<typeof monitorFilterClauseSchema>;

/** Columns a filter may reference. Shared with the write-time validator (EC-7). */
export const KNOWN_FILTER_COLUMNS = [
  "name",
  "model",
  "provider",
  "sessionId",
  "statusCode",
  "toolName",
] as const;

export type FilterColumn = (typeof KNOWN_FILTER_COLUMNS)[number];

export type FilterOperator =
  | "eq"
  | "contains"
  | "notContains"
  | "startsWith"
  | "endsWith"
  | "anyOf"
  | "noneOf";

export interface FilterClause {
  column: FilterColumn;
  op: FilterOperator;
  value: string | string[];
}

/** One clause of an evaluator filter: a column clause or a span attribute clause. */
export type TraceFilterClause = FilterClause | MonitorFilterClause;

/**
 * What a run asks of the store for the span attribute clauses of a filter. The clauses are
 * decided in SQL, so the engine cannot decide them over the spans it holds.
 */
export interface TraceAttributeSelection {
  /** Of `traceIds`, in their order, those whose spans satisfy every clause. */
  tracesSatisfying(workspaceId: string, clauses: readonly MonitorFilterClause[], traceIds: readonly string[]): Promise<string[]>;
  /** The most recently updated traces whose spans satisfy every clause, at most `limit`, newest first. */
  newestTracesSatisfying(workspaceId: string, clauses: readonly MonitorFilterClause[], limit: number): Promise<string[]>;
}

/** True for a span attribute clause, which names an `attribute` instead of a `column`. */
function isAttributeClause(clause: unknown): boolean {
  return typeof clause === "object" && clause !== null && "attribute" in clause;
}

/**
 * A stored filter split into the clauses `matchesFilter` decides and the span attribute clauses
 * the SQL fragment decides. The filter was checked by `validateFilter` when it was written.
 */
export function splitFilter(filter: readonly unknown[]): { columns: FilterClause[]; attributes: MonitorFilterClause[] } {
  const columns: FilterClause[] = [];
  const attributes: MonitorFilterClause[] = [];
  for (const clause of filter) {
    if (isAttributeClause(clause)) attributes.push(clause as MonitorFilterClause);
    else columns.push(clause as FilterClause);
  }
  return { columns, attributes };
}

/**
 * Raised when a filter references a column that cannot be evaluated.
 *
 * This fails LOUD by design. Blueprint AP-5 recorded the reference's mistake:
 * its in-memory evaluator caught errors and returned `false`, and the false
 * branch had a side effect — it cancelled a pending job. Fail-closed is the
 * wrong polarity whenever "no match" is not a no-op. A typo must surface, not
 * silently disable evaluation.
 *
 * The write-time validator (T2.3) is what keeps this from ever being thrown by
 * a job in production; this is the read-side backstop.
 */
export class UnknownFilterColumnError extends Error {
  constructor(public readonly column: string) {
    super(
      `Unknown filter column "${column}". Known columns: ${KNOWN_FILTER_COLUMNS.join(", ")}`,
    );
    this.name = "UnknownFilterColumnError";
  }
}

/** True when `column` is evaluable. Exported so T2.3 validates against one list. */
export function isKnownFilterColumn(column: string): column is FilterColumn {
  return (KNOWN_FILTER_COLUMNS as readonly string[]).includes(column);
}

/** Operators asserting absence — they must hold for EVERY span, not merely one. */
const NEGATIVE_OPS: ReadonlySet<FilterOperator> = new Set([
  "notContains",
  "noneOf",
]);

function readColumn(span: Span, column: FilterColumn): string | undefined {
  const raw = (span as unknown as Record<string, unknown>)[column];
  return typeof raw === "string" ? raw : undefined;
}

/** Does ONE span satisfy the positive form of this clause? */
function spanSatisfies(span: Span, clause: FilterClause): boolean {
  const actual = readColumn(span, clause.column);
  if (actual === undefined) return false;

  switch (clause.op) {
    case "eq":
      return actual === clause.value;
    case "contains":
    case "notContains":
      return actual.includes(String(clause.value));
    case "startsWith":
      return actual.startsWith(String(clause.value));
    case "endsWith":
      return actual.endsWith(String(clause.value));
    case "anyOf":
    case "noneOf":
      return (
        Array.isArray(clause.value) && clause.value.includes(actual)
      );
  }
}

/**
 * Trace-level semantics: a positive clause holds when SOME span satisfies it
 * (so "this trace used a tool AND ran on claude" can be satisfied by two
 * different spans), and a negative clause holds only when NO span does.
 *
 * The asymmetry is load-bearing. Evaluating a negative clause as "some span
 * does not contain X" would make it trivially true on any multi-span trace —
 * the opposite of what the operator asked for.
 *
 * It takes the column clauses of a filter only (`splitFilter`): a span attribute clause has no
 * column and is decided in SQL.
 */
export function matchesFilter(
  spans: readonly Span[],
  filter: readonly FilterClause[],
): boolean {
  for (const clause of filter) {
    if (!isKnownFilterColumn(clause.column)) {
      throw new UnknownFilterColumnError(clause.column);
    }
    const someSpanSatisfies = spans.some((s) => spanSatisfies(s, clause));
    const holds = NEGATIVE_OPS.has(clause.op)
      ? !someSpanSatisfies
      : someSpanSatisfies;
    if (!holds) return false;
  }
  return true;
}

/** Operators a stored filter may use. Single source for the write-time check. */
const KNOWN_OPERATORS: readonly FilterOperator[] = [
  "eq",
  "contains",
  "notContains",
  "startsWith",
  "endsWith",
  "anyOf",
  "noneOf",
];

/**
 * A column clause as the API document describes it. `validateFilter` holds the finer rules (the
 * value a set operator needs), and runs before the body is parsed. Keys beyond the three are kept
 * as stored before, so the schema only names the shape.
 */
const columnFilterClauseSchema = z
  .object({
    column: z.enum(KNOWN_FILTER_COLUMNS),
    op: z.enum(KNOWN_OPERATORS as [FilterOperator, ...FilterOperator[]]),
    value: z.union([z.string(), z.array(z.string())]),
  })
  .passthrough();

/** One clause of an evaluator filter, for the request body schema and the API document. */
export const traceFilterClauseSchema = z
  .union([monitorFilterClauseSchema, columnFilterClauseSchema])
  .describe(
    "A span attribute clause holds when some span of the trace carries `attribute` with `value` (eq) or with one of the values (anyOf); at most 10 per filter. A column clause tests a span column.",
  );

/** The first problem zod found in a span attribute clause, as one line. */
function attributeClauseProblem(raw: unknown): string | null {
  const parsed = monitorFilterClauseSchema.safeParse(raw);
  if (parsed.success) return null;
  const issue = parsed.error.issues[0];
  const at = issue !== undefined && issue.path.length > 0 ? `${issue.path.join(".")}: ` : "";
  return `${at}${issue?.message ?? "invalid span attribute clause"}`;
}

/**
 * Write-time validation (M134 T2.3 / EC-7). Returns a human-readable reason, or
 * `null` when the filter is storable.
 *
 * This is the half that keeps `UnknownFilterColumnError` from ever being thrown
 * by a job in production. Validating only at evaluation time — the alternative
 * the blueprint's filter ADR rejects — turns one typo into a job that fails on
 * every claim, is reclaimed by the orphan scan, and fails again indefinitely.
 *
 * It shares `KNOWN_FILTER_COLUMNS` with `matchesFilter` by construction, so the
 * write-time and read-time views of "a valid column" cannot drift apart. The
 * reference had exactly that drift: filters the API accepted, the worker could
 * not evaluate, until a guard was retro-fitted after the regression shipped.
 */
export function validateFilter(filter: unknown): string | null {
  if (filter === undefined || filter === null) return null;
  if (!Array.isArray(filter)) return "filter must be an array of clauses";

  let attributeClauses = 0;
  for (const [i, raw] of filter.entries()) {
    if (typeof raw !== "object" || raw === null) {
      return `filter[${i}] must be an object`;
    }
    // A span attribute clause takes the monitor filter's schema whole (#123): the same key rule,
    // `eq` and `anyOf` only, and no other key, so a clause naming a column as well is refused.
    if (isAttributeClause(raw)) {
      attributeClauses += 1;
      const problem = attributeClauseProblem(raw);
      if (problem !== null) return `filter[${i}]: ${problem}`;
      continue;
    }
    const { column, op, value } = raw as Record<string, unknown>;

    if (typeof column !== "string" || !isKnownFilterColumn(column)) {
      return `filter[${i}]: unknown column "${String(column)}". Known columns: ${KNOWN_FILTER_COLUMNS.join(", ")}`;
    }
    if (typeof op !== "string" || !KNOWN_OPERATORS.includes(op as FilterOperator)) {
      return `filter[${i}]: unknown operator "${String(op)}". Known operators: ${KNOWN_OPERATORS.join(", ")}`;
    }
    // Set operators need a list; the rest need a scalar. Accepting the wrong
    // shape here would store a clause that silently never matches.
    const wantsArray = op === "anyOf" || op === "noneOf";
    if (wantsArray && !(Array.isArray(value) && value.every((v) => typeof v === "string"))) {
      return `filter[${i}]: operator "${op}" requires value to be a string[]`;
    }
    if (!wantsArray && typeof value !== "string") {
      return `filter[${i}]: operator "${op}" requires value to be a string`;
    }
  }
  // Each span attribute clause is a query on the stored spans: bounded as a monitor filter is.
  if (attributeClauses > MAX_MONITOR_FILTER_CLAUSES) {
    return `filter holds ${attributeClauses} span attribute clauses; at most ${MAX_MONITOR_FILTER_CLAUSES} are allowed`;
  }
  return null;
}

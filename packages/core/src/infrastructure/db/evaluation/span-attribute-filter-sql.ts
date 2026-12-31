import type { Queryable } from "../../../domain/evaluation/eval-job-claim.js";
import type { MonitorFilterClause, TraceAttributeSelection } from "../../../domain/evaluation/trace-filter.js";

/**
 * The SQL of a span attribute filter: a monitor filter (#115) and the span attribute clauses of
 * an evaluator filter (#123). Every query that asks which traces such a filter selects goes
 * through this one fragment: the drill-down list and the windowed count of the repository, the
 * single-trace and rate window reads of the alert daemon, the automatic evaluation the ingest
 * queues and the traces a run scores. So a monitor and an evaluator never disagree on which traces
 * carry `agent.version = v2`.
 *
 * It holds for a trace when every clause of the filter holds on some span of the trace in its
 * workspace. That is a trace-level test on purpose: a customer often writes the verdict as
 * `eval.<name>.*` on a span of its own, which does not carry the agent's attributes, and a trace
 * arrives over several batches. An empty filter holds for every trace.
 *
 * The clauses are read from jsonb inside the statement, so no clause text is ever written into
 * the SQL: `filterExpr` is either the `filter` column of the monitor row the query joins, or a
 * bound parameter cast to jsonb. Only `eq` and `anyOf` exist (`monitorFilterClauseSchema`); any
 * other op matches nothing. `anyOf` asks whether the span's value is an element of the clause's
 * jsonb array (`?`); a span without the attribute gives NULL there, which is no match.
 *
 * `subject` names the workspace and trace the filter is asked about: by default the verdict row
 * `se` the monitor queries join. The inner lookup goes through `spans_trace_id_idx`: a trace holds
 * few spans, so the attribute test runs on a handful of rows and needs no index of its own.
 */
export function traceSatisfiesFilterSql(
  filterExpr: string,
  subject: { workspaceId: string; traceId: string } = { workspaceId: "se.workspace_id", traceId: "se.trace_id" },
): string {
  return `NOT EXISTS (
    SELECT 1 FROM jsonb_array_elements(${filterExpr}) AS f(clause)
     WHERE NOT EXISTS (
       SELECT 1 FROM spans s
        WHERE s.workspace_id = ${subject.workspaceId} AND s.trace_id = ${subject.traceId}
          AND CASE f.clause ->> 'op'
            WHEN 'eq' THEN s.attributes ->> (f.clause ->> 'attribute') = f.clause ->> 'value'
            WHEN 'anyOf' THEN (f.clause -> 'value') ? (s.attributes ->> (f.clause ->> 'attribute'))
            ELSE false
          END
     )
  )`;
}

/** Of `traceIds`, in their order, those whose stored spans satisfy every clause. */
export async function tracesSatisfyingAttributes(
  q: Queryable,
  workspaceId: string,
  clauses: readonly MonitorFilterClause[],
  traceIds: readonly string[],
): Promise<string[]> {
  if (traceIds.length === 0) return [];
  const { rows } = await q.query(
    `SELECT t.trace_id
       FROM jsonb_array_elements_text($2::jsonb) WITH ORDINALITY AS t(trace_id, position)
      WHERE ${traceSatisfiesFilterSql("$3::jsonb", { workspaceId: "$1::text", traceId: "t.trace_id" })}
      ORDER BY t.position`,
    [workspaceId, JSON.stringify(traceIds), JSON.stringify(clauses)],
  );
  return rows.map((r) => String(r["trace_id"]));
}

/**
 * The most recently updated traces of the workspace whose stored spans satisfy every clause, at
 * most `limit`, newest first: the order a run lists traces in when it is given none. It walks
 * `traces_workspace_updated_idx` and tests each trace until it has `limit`, so a filter that few
 * traces satisfy reads more of the workspace before it answers.
 */
export async function newestTracesSatisfyingAttributes(
  q: Queryable,
  workspaceId: string,
  clauses: readonly MonitorFilterClause[],
  limit: number,
): Promise<string[]> {
  const { rows } = await q.query(
    `SELECT tr.trace_id
       FROM traces tr
      WHERE tr.workspace_id = $1
        AND ${traceSatisfiesFilterSql("$2::jsonb", { workspaceId: "tr.workspace_id", traceId: "tr.trace_id" })}
      ORDER BY tr.updated_at DESC
      LIMIT $3`,
    [workspaceId, JSON.stringify(clauses), Math.max(0, Math.floor(limit))],
  );
  return rows.map((r) => String(r["trace_id"]));
}

/** The {@link TraceAttributeSelection} a run uses, over the pool the repositories share. */
export function traceAttributeSelectionFromPool(q: Queryable): TraceAttributeSelection {
  return {
    tracesSatisfying: (workspaceId, clauses, traceIds) => tracesSatisfyingAttributes(q, workspaceId, clauses, traceIds),
    newestTracesSatisfying: (workspaceId, clauses, limit) => newestTracesSatisfyingAttributes(q, workspaceId, clauses, limit),
  };
}

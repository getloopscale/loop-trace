/**
 * The SQL of a monitor filter (#115), shared by every query that counts a monitor's verdicts:
 * the drill-down list and the windowed count of the repository, and the single-trace and rate
 * window reads of the alert daemon. One fragment, so the four never disagree on which traces a
 * monitor watches.
 *
 * It holds for the verdict `se` when every clause of the filter holds on some span of the
 * verdict's trace in the verdict's workspace. That is a trace-level test on purpose: a customer
 * often writes the verdict as `eval.<name>.*` on a span of its own, which does not carry the
 * agent's attributes. An empty filter holds for every verdict.
 *
 * The clauses are read from jsonb inside the statement, so no clause text is ever written into
 * the SQL: `filterExpr` is either the `filter` column of the monitor row the query joins, or a
 * bound parameter cast to jsonb. Only `eq` and `anyOf` exist (`monitorFilterClauseSchema`); any
 * other op matches nothing. `anyOf` asks whether the span's value is an element of the clause's
 * jsonb array (`?`); a span without the attribute gives NULL there, which is no match.
 *
 * The inner lookup goes through `spans_trace_id_idx`: a trace holds few spans, so the attribute
 * test runs on a handful of rows and needs no index of its own.
 */
export function traceSatisfiesFilterSql(filterExpr: string): string {
  return `NOT EXISTS (
    SELECT 1 FROM jsonb_array_elements(${filterExpr}) AS f(clause)
     WHERE NOT EXISTS (
       SELECT 1 FROM spans s
        WHERE s.workspace_id = se.workspace_id AND s.trace_id = se.trace_id
          AND CASE f.clause ->> 'op'
            WHEN 'eq' THEN s.attributes ->> (f.clause ->> 'attribute') = f.clause ->> 'value'
            WHEN 'anyOf' THEN (f.clause -> 'value') ? (s.attributes ->> (f.clause ->> 'attribute'))
            ELSE false
          END
     )
  )`;
}

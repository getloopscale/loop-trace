/**
 * Drizzle adapter for {@link EvaluationRepository} (#105): one evaluator's rows of
 * `span_evaluations`, by the time each was written. Every query is workspace scoped (M22), and it
 * reads through `span_evaluations_workspace_name_evaluated_idx`.
 *
 * The cursor holds the time in whole microseconds, Postgres's own precision, so a page boundary
 * between two verdicts written in the same millisecond is exact.
 */
import { sql, type SQL } from "drizzle-orm";
import { drizzle, type NodePgDatabase } from "drizzle-orm/node-postgres";
import type pg from "pg";

import type {
  EvaluationCursor,
  EvaluationPageRow,
  EvaluationRepository,
} from "../../../domain/evaluation/evaluation-list.js";

interface Row {
  id: string;
  trace_id: string;
  span_id: string;
  label: string | null;
  score: number | null;
  explanation: string | null;
  judge_model: string | null;
  prompt_hash: string | null;
  cost_usd: number | null;
  evaluated_at: string;
  evaluated_at_micros: string;
}

/** `timestamptz` from a whole number of microseconds since the epoch, with no float on the way. */
const atMicros = (micros: string): SQL =>
  sql`(timestamptz 'epoch' + ${micros}::bigint * interval '1 microsecond')`;

export class DrizzleEvaluationRepository implements EvaluationRepository {
  constructor(private readonly db: NodePgDatabase) {}

  async listEvaluations(
    workspaceId: string,
    evaluatorName: string,
    query: { from: Date; to: Date; label?: string; after?: EvaluationCursor; limit: number },
  ): Promise<EvaluationPageRow[]> {
    const label = query.label !== undefined ? sql`AND se.label = ${query.label}` : sql``;
    const after =
      query.after !== undefined
        ? sql`AND (se.evaluated_at, se.id) > (${atMicros(query.after.evaluatedAtMicros)}, ${query.after.id}::uuid)`
        : sql``;
    const res = await this.db.execute(sql`
      SELECT se.id, se.trace_id, se.span_id, se.label, se.score, se.explanation, se.judge_model,
        se.prompt_hash, se.cost_usd,
        to_char(se.evaluated_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS evaluated_at,
        (extract(epoch FROM se.evaluated_at) * 1000000)::bigint::text AS evaluated_at_micros
      FROM span_evaluations se
      WHERE se.workspace_id = ${workspaceId} AND se.name = ${evaluatorName}
        AND se.evaluated_at >= ${query.from.toISOString()}::timestamptz
        AND se.evaluated_at < ${query.to.toISOString()}::timestamptz
        ${label} ${after}
      ORDER BY se.evaluated_at, se.id
      LIMIT ${query.limit}
    `);
    return (res.rows as unknown as Row[]).map((r) => ({
      evaluation: {
        traceId: r.trace_id,
        spanId: r.span_id,
        label: r.label,
        score: r.score,
        explanation: r.explanation,
        judgeModel: r.judge_model,
        promptHash: r.prompt_hash,
        costUsd: r.cost_usd,
        evaluatedAt: r.evaluated_at,
      },
      cursor: { evaluatedAtMicros: r.evaluated_at_micros, id: r.id },
    }));
  }
}

/** An evaluation repository on an existing pool, so the api package needs no drizzle import. */
export function evaluationRepoFromPool(pool: pg.Pool): DrizzleEvaluationRepository {
  return new DrizzleEvaluationRepository(drizzle(pool));
}

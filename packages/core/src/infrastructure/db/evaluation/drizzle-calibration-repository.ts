/**
 * Drizzle adapter for {@link CalibrationRepository} (#74). Reads an evaluator's verdicts and the
 * ground truth labels of the traces that started in a period, and stores each calibration run.
 * Every query is workspace scoped (M22), and the table carries the fail-closed RLS policy of 0033.
 *
 * The period is over the trace's start time, not `traces.updated_at`: a calibration asks about the
 * traces of a period, and a later recompute must not move a trace out of the period it ran in.
 */
import { and, desc, eq, sql, type SQL } from "drizzle-orm";
import { drizzle, type NodePgDatabase } from "drizzle-orm/node-postgres";
import type pg from "pg";

import type {
  CalibrationRecord,
  CalibrationRepository,
  GroundTruthSource,
  LabelledRow,
  NewCalibration,
} from "../../../domain/evaluation/calibration.js";
import { calibrationRecordSchema } from "../../../domain/evaluation/calibration.js";
import { DEFAULT_ANNOTATOR_KIND } from "../../../domain/observability/annotation.js";
import { isUuid } from "../uuid.js";
import { evaluatorCalibrations } from "../schema.js";

type CalibrationRow = typeof evaluatorCalibrations.$inferSelect;

/** A Date as the decimal nanosecond string `traces.start_time_unix_nano` holds. */
function unixNano(d: Date): string {
  return (BigInt(d.getTime()) * 1_000_000n).toString();
}

function toRecord(row: CalibrationRow): CalibrationRecord {
  return calibrationRecordSchema.parse({
    id: row.id,
    evaluatorId: row.evaluatorId,
    evaluatorName: row.evaluatorName,
    createdAt: row.createdAt.toISOString(),
    from: row.periodFrom.toISOString(),
    to: row.periodTo.toISOString(),
    groundTruth: row.groundTruth,
    mapping: row.labelMapping,
    judgeLabels: row.judgeLabels,
    truthResolution: row.truthResolution,
    judgeModel: row.judgeModel,
    promptHash: row.promptHash,
    n: row.n,
    abstained: row.abstained,
    confusion: { truePass: row.truePass, falsePass: row.falsePass, falseFail: row.falseFail, trueFail: row.trueFail },
    agreement: row.agreement,
    kappa: row.kappa,
    kappaStandardError: row.kappaStandardError,
    truePositiveRate: row.truePositiveRate,
    falsePassRate: row.falsePassRate,
    abstentionRate: row.abstentionRate,
    excluded: row.excluded,
    pairedBy: row.pairedBy,
    truncated: row.truncated,
  });
}

function toLabelled(rows: unknown[]): LabelledRow[] {
  return (rows as { trace_id: string; span_id: string; label: string | null; at?: string | null }[]).map((r) => ({
    traceId: r.trace_id,
    spanId: r.span_id,
    label: r.label,
    ...(r.at !== undefined ? { at: r.at } : {}),
  }));
}

export class DrizzleCalibrationRepository implements CalibrationRepository {
  constructor(private readonly db: NodePgDatabase) {}

  async loadCalibrationRows(
    workspaceId: string,
    evaluatorName: string,
    groundTruth: GroundTruthSource,
    from: Date,
    to: Date,
    limit: number,
  ): Promise<{ judgeRows: LabelledRow[]; truthRows: LabelledRow[]; truncated: boolean }> {
    const inPeriod: SQL = sql`t.start_time_unix_nano ~ '^\\d+$'
      AND t.start_time_unix_nano::numeric >= ${unixNano(from)}::numeric
      AND t.start_time_unix_nano::numeric < ${unixNano(to)}::numeric`;

    // limit + 1 tells "exactly limit" apart from "more than limit".
    const judgeRes = await this.db.execute(sql`
      SELECT se.trace_id, se.span_id, se.label
      FROM span_evaluations se
      JOIN traces t ON t.trace_id = se.trace_id AND t.workspace_id = se.workspace_id
      WHERE se.workspace_id = ${workspaceId} AND se.name = ${evaluatorName} AND ${inPeriod}
      ORDER BY se.trace_id, se.span_id
      LIMIT ${limit + 1}
    `);
    const truncated = judgeRes.rows.length > limit;
    const judgeRows = toLabelled(judgeRes.rows.slice(0, limit));
    if (judgeRows.length === 0) return { judgeRows, truthRows: [], truncated };

    // Ground truth is read only for the traces the verdicts are on, so its size follows theirs.
    // `at` is when the label was given, in nanoseconds: the last write of an annotation, the
    // resolution of a labeling queue item, the start
    // of the span an `eval.<name>.label` came on (its evaluation time when the span is missing or
    // its start is not a number).
    const traceIds = [...new Set(judgeRows.map((r) => r.traceId))];
    const traceList = sql.join(traceIds.map((id) => sql`${id}`), sql`, `);
    const truthRes =
      groundTruth.source === "annotation"
        ? await this.db.execute(sql`
            SELECT a.trace_id, a.span_id, a.label,
              (floor(extract(epoch FROM a.updated_at) * 1000000)::numeric * 1000)::text AS at
            FROM annotations a
            WHERE a.workspace_id = ${workspaceId} AND a.name = ${groundTruth.name}
              AND a.annotator_kind = ${groundTruth.annotatorKind ?? DEFAULT_ANNOTATOR_KIND}
              AND a.label IS NOT NULL AND a.trace_id IN (${traceList})
          `)
        : groundTruth.source === "labeling_queue"
          ? // A span enqueued again after a review holds one row per review: its latest resolution
            // is what a person now says about it, so an earlier one is never a second label. A
            // named review (#134) reads only its own items, so another judge's review never counts.
            await this.db.execute(sql`
              SELECT DISTINCT ON (q.trace_id, q.span_id) q.trace_id, q.span_id, q.label,
                (floor(extract(epoch FROM q.resolved_at) * 1000000)::numeric * 1000)::text AS at
              FROM labeling_queue_items q
              WHERE q.workspace_id = ${workspaceId} AND q.status = 'resolved'
                AND q.label IS NOT NULL AND q.resolved_at IS NOT NULL AND q.trace_id IN (${traceList})
                ${groundTruth.name !== undefined ? sql`AND q.review_name = ${groundTruth.name}` : sql``}
              ORDER BY q.trace_id, q.span_id, q.resolved_at DESC, q.id DESC
            `)
          : await this.db.execute(sql`
            SELECT se.trace_id, se.span_id, se.label,
              coalesce(
                -- A span can be stored more than once (its key holds ingested_at): take the last copy.
                (SELECT s.start_time_unix_nano FROM spans s
                  WHERE s.workspace_id = se.workspace_id AND s.trace_id = se.trace_id AND s.span_id = se.span_id
                    AND s.start_time_unix_nano ~ '^\\d+$'
                  ORDER BY s.ingested_at DESC LIMIT 1),
                (floor(extract(epoch FROM se.evaluated_at) * 1000000)::numeric * 1000)::text
              ) AS at
            FROM span_evaluations se
            WHERE se.workspace_id = ${workspaceId} AND se.name = ${groundTruth.name}
              AND se.label IS NOT NULL AND se.trace_id IN (${traceList})
          `);
    return { judgeRows, truthRows: toLabelled(truthRes.rows), truncated };
  }

  async saveCalibration(workspaceId: string, run: NewCalibration): Promise<CalibrationRecord> {
    const rows = await this.db
      .insert(evaluatorCalibrations)
      .values({
        workspaceId,
        evaluatorId: run.evaluatorId,
        evaluatorName: run.evaluatorName,
        periodFrom: new Date(run.from),
        periodTo: new Date(run.to),
        groundTruth: run.groundTruth,
        labelMapping: run.mapping,
        judgeLabels: run.judgeLabels,
        truthResolution: run.truthResolution,
        judgeModel: run.judgeModel,
        promptHash: run.promptHash,
        n: run.n,
        abstained: run.abstained,
        truePass: run.confusion.truePass,
        falsePass: run.confusion.falsePass,
        falseFail: run.confusion.falseFail,
        trueFail: run.confusion.trueFail,
        agreement: run.agreement,
        kappa: run.kappa,
        kappaStandardError: run.kappaStandardError,
        truePositiveRate: run.truePositiveRate,
        falsePassRate: run.falsePassRate,
        abstentionRate: run.abstentionRate,
        excluded: run.excluded,
        pairedBy: run.pairedBy,
        truncated: run.truncated,
      })
      .returning();
    return toRecord(rows[0]!);
  }

  async listCalibrations(workspaceId: string, evaluatorId: string): Promise<CalibrationRecord[]> {
    if (!isUuid(evaluatorId)) return []; // a non-uuid path param is absence, not a 500 (22P02)
    const rows = await this.db
      .select()
      .from(evaluatorCalibrations)
      .where(and(eq(evaluatorCalibrations.workspaceId, workspaceId), eq(evaluatorCalibrations.evaluatorId, evaluatorId)))
      .orderBy(desc(evaluatorCalibrations.createdAt), desc(evaluatorCalibrations.id));
    return rows.map(toRecord);
  }
}

/** A calibration repository on an existing pool, so the api package needs no drizzle import. */
export function calibrationRepoFromPool(pool: pg.Pool): DrizzleCalibrationRepository {
  return new DrizzleCalibrationRepository(drizzle(pool));
}

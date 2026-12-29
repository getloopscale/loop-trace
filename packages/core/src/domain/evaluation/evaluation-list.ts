/**
 * The verdicts one evaluator recorded, listed by the time they were written (#105). A caller that
 * acts on a judge's failures reads them here instead of running the judge a second time.
 *
 * Pages are keyset pages over `(evaluatedAt, id)`, oldest first: a verdict written while a caller
 * pages lands after its cursor and is read on a later page, never skipped. A verdict written again
 * moves to its new time, so a caller that pages across a rewrite can read it twice.
 */
import { z } from "zod";

/** The page size when the request names none, and the largest page one request reads. */
export const DEFAULT_EVALUATIONS_PAGE = 100;
export const MAX_EVALUATIONS_PAGE = 500;

/** Where a page ended: the time of its last verdict, in microseconds since the epoch, and its id. */
export interface EvaluationCursor {
  evaluatedAtMicros: string;
  id: string;
}

const CURSOR_SHAPE = z
  .object({
    t: z.string().regex(/^\d{1,19}$/),
    id: z.string().uuid(),
  })
  .strict();

/** The opaque cursor a page answers as `nextCursor`. */
export function encodeEvaluationCursor(cursor: EvaluationCursor): string {
  return Buffer.from(JSON.stringify({ t: cursor.evaluatedAtMicros, id: cursor.id }), "utf8").toString("base64url");
}

/** The position a cursor names, or null when it is not one this module issued. */
export function decodeEvaluationCursor(raw: string): EvaluationCursor | null {
  let decoded: unknown;
  try {
    decoded = JSON.parse(Buffer.from(raw, "base64url").toString("utf8"));
  } catch {
    return null;
  }
  const parsed = CURSOR_SHAPE.safeParse(decoded);
  return parsed.success ? { evaluatedAtMicros: parsed.data.t, id: parsed.data.id } : null;
}

/** The query of `GET /v1/evaluators/:id/evaluations`. */
export const evaluationListQuerySchema = z
  .object({
    /** Period over the time the verdict was written, `from` inclusive, `to` exclusive. */
    from: z.string().datetime({ offset: true }),
    to: z.string().datetime({ offset: true }),
    /** Only verdicts with this label. */
    label: z.string().min(1).max(256).optional(),
    cursor: z
      .string()
      .min(1)
      .max(512)
      .refine((c) => decodeEvaluationCursor(c) !== null, { message: "not a cursor this server issued" })
      .optional(),
    limit: z.coerce.number().int().min(1).max(MAX_EVALUATIONS_PAGE).default(DEFAULT_EVALUATIONS_PAGE),
  })
  .strict()
  .refine((q) => Date.parse(q.from) < Date.parse(q.to), { message: "from must be before to", path: ["to"] });

export type EvaluationListQuery = z.infer<typeof evaluationListQuerySchema>;

/** One verdict, as the list returns it. */
export const listedEvaluationSchema = z
  .object({
    traceId: z.string(),
    spanId: z.string(),
    label: z.string().nullable(),
    score: z.number().nullable(),
    explanation: z.string().nullable(),
    /** The model the judge called, or null for a rule, a deterministic metric or a verdict written before it was kept. */
    judgeModel: z.string().nullable(),
    /** `sha256:<hex>` of the judge prompt or the decisions question, or null when no judge wrote it. */
    promptHash: z.string().nullable(),
    /** What the call behind the verdict cost, in USD, when its provider reported usage. */
    costUsd: z.number().nullable(),
    /** When the verdict was last written (ISO 8601). */
    evaluatedAt: z.string(),
  })
  .strict();

export type ListedEvaluation = z.infer<typeof listedEvaluationSchema>;

export const evaluationsListResponseSchema = z
  .object({
    evaluations: z.array(listedEvaluationSchema),
    /** Pass as `cursor` for the next page; null on the last one. */
    nextCursor: z.string().nullable(),
  })
  .strict();

export type EvaluationsListResponse = z.infer<typeof evaluationsListResponseSchema>;

/** One page as the store reads it: each verdict with the cursor that points just past it. */
export interface EvaluationPageRow {
  evaluation: ListedEvaluation;
  cursor: EvaluationCursor;
}

/** Persistence port for reading an evaluator's verdicts. Every read is workspace scoped. */
export interface EvaluationRepository {
  /**
   * Verdicts named `evaluatorName` written in [from, to), oldest first, after `after` when given,
   * at most `limit` rows.
   */
  listEvaluations(
    workspaceId: string,
    evaluatorName: string,
    query: { from: Date; to: Date; label?: string; after?: EvaluationCursor; limit: number },
  ): Promise<EvaluationPageRow[]>;
}

/**
 * The page the API answers, from `limit + 1` rows read: the extra row only says another page
 * exists, and the cursor points past the last row returned.
 */
export function evaluationsPage(rows: EvaluationPageRow[], limit: number): EvaluationsListResponse {
  const page = rows.slice(0, limit);
  const last = page[page.length - 1];
  return {
    evaluations: page.map((r) => r.evaluation),
    nextCursor: rows.length > limit && last !== undefined ? encodeEvaluationCursor(last.cursor) : null,
  };
}

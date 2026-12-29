/**
 * The verdicts one evaluator recorded (#105): `GET /v1/evaluators/:id/evaluations` lists them by
 * the time they were written, with an optional label and a cursor. The workspace comes from the
 * Principal (M22), so another workspace's evaluator is not found, the same as one that never existed.
 */
import type { Context } from "hono";

import {
  apiError,
  decodeEvaluationCursor,
  evaluationListQuerySchema,
  evaluationsListResponseSchema,
  evaluationsPage,
  zodFieldErrors,
} from "@looptrace/core";

import { getPrincipal } from "../auth/middleware.js";
import type { EvaluatorApiDeps } from "./evaluators.js";

export async function listEvaluationsHandler(c: Context, deps: EvaluatorApiDeps): Promise<Response> {
  const ws = getPrincipal(c).workspaceId;
  if (deps.evaluations === undefined) {
    return c.json(apiError("EVALUATIONS_UNAVAILABLE", "evaluation listing is not enabled on this server"), 503);
  }
  const parsed = evaluationListQuerySchema.safeParse(c.req.query());
  if (!parsed.success) {
    return c.json(apiError("INVALID_QUERY", "invalid query", zodFieldErrors(parsed.error)), 400);
  }
  const ev = await deps.repo.getEvaluator(c.req.param("id") ?? "", ws);
  if (ev === null) return c.json(apiError("EVALUATOR_NOT_FOUND", "not found"), 404);

  const q = parsed.data;
  const after = q.cursor !== undefined ? decodeEvaluationCursor(q.cursor) ?? undefined : undefined;
  // One row past the page says whether another page exists.
  const rows = await deps.evaluations.listEvaluations(ws, ev.name, {
    from: new Date(q.from),
    to: new Date(q.to),
    ...(q.label !== undefined ? { label: q.label } : {}),
    ...(after !== undefined ? { after } : {}),
    limit: q.limit + 1,
  });
  return c.json(evaluationsListResponseSchema.parse(evaluationsPage(rows, q.limit)), 200);
}

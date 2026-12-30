ALTER TABLE "traces" ADD COLUMN "error_span_count" integer;--> statement-breakpoint
-- A trace's status is that of its root spans (#126), the rule `save()` now applies at every
-- recompute: `error` when a root span errored, `ok` otherwise, and any span while no root is
-- stored. This recomputes the stored status once, so an agent that recovered from a failed tool
-- call stops counting as a failed run, and fills the new count of errored spans of every trace.
-- The error codes are `ERROR_STATUS_CODES` in tool-stats.ts.
UPDATE "traces" t
SET "status_code" = r.status_code,
    "error_span_count" = r.error_span_count
FROM (
  SELECT "workspace_id", "trace_id",
         CASE WHEN coalesce(
                bool_or(coalesce("status_code" IN ('2', 'ERROR', 'STATUS_CODE_ERROR'), false)) FILTER (WHERE "parent_span_id" IS NULL),
                bool_or(coalesce("status_code" IN ('2', 'ERROR', 'STATUS_CODE_ERROR'), false)))
              THEN 'error' ELSE 'ok' END AS status_code,
         (count(*) FILTER (WHERE coalesce("status_code" IN ('2', 'ERROR', 'STATUS_CODE_ERROR'), false)))::int AS error_span_count
  FROM "spans"
  GROUP BY "workspace_id", "trace_id"
) r
WHERE t."workspace_id" = r."workspace_id"
  AND t."trace_id" = r."trace_id";

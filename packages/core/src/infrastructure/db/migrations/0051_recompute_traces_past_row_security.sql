-- Migrations 0048 and 0050 recompute every trace from its spans, and on a database migrated by
-- the owner of the tables they changed nothing (#136). `traces` and `spans` force row level
-- security (0033), the owner has neither superuser nor BYPASSRLS, and with no `app.workspace_id`
-- set it sees no row, so each UPDATE matched none and was recorded as applied.
--
-- This redoes both recomputes with the owner exempt from the policies for the length of this
-- migration. Drizzle applies every pending migration in one transaction, so `NO FORCE` is never
-- visible to another session: the ALTERs hold an ACCESS EXCLUSIVE lock on both tables until the
-- commit, and the tables are forced again before it. A failure anywhere rolls all of it back.
-- `SET row_security = off` would not do: for a role row security applies to, it raises an error
-- instead of exempting it. The owner is the only role that may run these ALTERs, so a migration
-- run by any other role fails here, loudly.
--
-- Both updates touch only rows whose stored values differ, so running this again changes nothing.
ALTER TABLE "traces" NO FORCE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "spans" NO FORCE ROW LEVEL SECURITY;--> statement-breakpoint

-- Under row level security the updates below match no row and raise nothing. If it still
-- applies to the role running this, stop here, so the migration is not recorded as applied.
DO $$
BEGIN
    IF row_security_active('public.traces') OR row_security_active('public.spans') THEN
        RAISE EXCEPTION '0051 cannot recompute traces as %: row level security still applies to it on traces or spans', current_user;
    END IF;
END $$;--> statement-breakpoint

-- 0048: the bounds of a trace with a root span are those of its root spans (#111).
UPDATE "traces" t
SET "start_time_unix_nano" = r.start_ns,
    "end_time_unix_nano" = r.end_ns
FROM (
  SELECT "workspace_id", "trace_id",
         min("start_time_unix_nano"::numeric)::text AS start_ns,
         max("end_time_unix_nano"::numeric)::text AS end_ns
  FROM "spans"
  WHERE "parent_span_id" IS NULL
  GROUP BY "workspace_id", "trace_id"
) r
WHERE t."workspace_id" = r."workspace_id"
  AND t."trace_id" = r."trace_id"
  AND (t."start_time_unix_nano" IS DISTINCT FROM r.start_ns
       OR t."end_time_unix_nano" IS DISTINCT FROM r.end_ns);--> statement-breakpoint

-- 0050: the status of a trace is that of its root spans, or of any span while no root is stored,
-- and `error_span_count` counts its errored spans (#126). `TRACE_STATUS_SQL` and
-- `TRACE_ERROR_SPAN_COUNT_SQL` in repo-shared.ts; the error codes are `ERROR_STATUS_CODES` in
-- tool-stats.ts.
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
  AND t."trace_id" = r."trace_id"
  AND (t."status_code" IS DISTINCT FROM r.status_code
       OR t."error_span_count" IS DISTINCT FROM r.error_span_count);--> statement-breakpoint

ALTER TABLE "traces" FORCE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "spans" FORCE ROW LEVEL SECURITY;

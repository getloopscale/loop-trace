-- A trace's bounds are those of its root spans (#111), the rule `save()` now applies at every
-- recompute. This recomputes the stored bounds once, so a trace that receives no further span
-- stops showing the time of a later evaluation span as its end. Only traces with a root span
-- change: without one, the bounds were already those of every span.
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
       OR t."end_time_unix_nano" IS DISTINCT FROM r.end_ns);

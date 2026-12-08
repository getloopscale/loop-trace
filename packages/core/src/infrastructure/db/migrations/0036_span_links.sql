-- OTLP span links (#2): spans of this or another trace a span is causally related to without
-- being their child. Ingest used to drop them. Nullable, so existing rows read as before; on
-- the partitioned table the column reaches every partition.
ALTER TABLE "spans" ADD COLUMN "links" jsonb;

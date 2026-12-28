-- A span's measured cost (#75): the USD its caller reported as `gen_ai.usage.cost`, which wins
-- over the price table for that span. Nullable, so existing spans keep being priced from their
-- tokens; on the partitioned table the column reaches every partition.
ALTER TABLE "spans" ADD COLUMN "reported_cost_usd" double precision;--> statement-breakpoint
-- Where a trace's cost came from: `reported`, `estimated` or `mixed`. Written with `cost_usd` at
-- every recompute; null for a trace last recomputed before this column existed.
ALTER TABLE "traces" ADD COLUMN "cost_source" text;

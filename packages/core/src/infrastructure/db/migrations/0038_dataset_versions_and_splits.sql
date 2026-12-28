-- Dataset versions, item splits and held-out draws (#72). Every item added to or removed from a
-- dataset bumps its version in the same statement; a run records the version it read, and the seed and
-- items of a held-out draw. Existing datasets start at version 1, existing items in the `fixed` split,
-- and existing runs carry no version (they were recorded before there was one).
ALTER TABLE "datasets" ADD COLUMN "version" integer DEFAULT 1 NOT NULL;--> statement-breakpoint
ALTER TABLE "dataset_items" ADD COLUMN "split" text DEFAULT 'fixed' NOT NULL;--> statement-breakpoint
ALTER TABLE "dataset_items" ADD COLUMN "expected" jsonb;--> statement-breakpoint
ALTER TABLE "dataset_items" ADD COLUMN "metadata" jsonb;--> statement-breakpoint
ALTER TABLE "experiment_runs" ADD COLUMN "dataset_version" integer;--> statement-breakpoint
ALTER TABLE "experiment_runs" ADD COLUMN "held_out_seed" text;--> statement-breakpoint
ALTER TABLE "experiment_runs" ADD COLUMN "held_out_count" integer;--> statement-breakpoint
ALTER TABLE "experiment_runs" ADD COLUMN "held_out_item_trace_ids" jsonb;

-- External experiment runs (#73): the caller runs each item outside LoopTrace and posts its result, so
-- a run has a mode, stays `running` until the caller finishes it, and an item carries the caller's own
-- verdict and score. Existing runs are `provider` runs; their items keep deriving pass from `scores`.
ALTER TABLE "experiment_runs" ADD COLUMN "mode" text DEFAULT 'provider' NOT NULL;--> statement-breakpoint
ALTER TABLE "experiment_runs" ADD COLUMN "finished_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "experiment_run_items" ADD COLUMN "passed" boolean;--> statement-breakpoint
ALTER TABLE "experiment_run_items" ADD COLUMN "score" double precision;

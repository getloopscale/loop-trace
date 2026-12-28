-- Calibration runs of an evaluator against ground truth (#74). Additive: a new table, nothing else
-- changes. Written once per run and read back newest first per evaluator.
CREATE TABLE "evaluator_calibrations" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"workspace_id" text DEFAULT 'default' NOT NULL,
	"evaluator_id" uuid NOT NULL,
	"evaluator_name" text NOT NULL,
	"period_from" timestamp with time zone NOT NULL,
	"period_to" timestamp with time zone NOT NULL,
	"ground_truth" jsonb NOT NULL,
	"label_mapping" jsonb NOT NULL,
	"judge_labels" jsonb NOT NULL,
	"judge_model" text,
	"prompt_hash" text,
	"n" integer NOT NULL,
	"abstained" integer NOT NULL,
	"true_pass" integer NOT NULL,
	"false_pass" integer NOT NULL,
	"false_fail" integer NOT NULL,
	"true_fail" integer NOT NULL,
	"agreement" double precision,
	"kappa" double precision,
	"kappa_standard_error" double precision,
	"true_positive_rate" double precision,
	"false_pass_rate" double precision,
	"abstention_rate" double precision,
	"excluded" jsonb NOT NULL,
	"truncated" boolean NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE INDEX "evaluator_calibrations_workspace_evaluator_idx" ON "evaluator_calibrations" USING btree ("workspace_id","evaluator_id","created_at");
--> statement-breakpoint
-- The same fail-closed isolation every workspace-scoped table has since 0033: an unset
-- app.workspace_id matches no row, and looptrace_worker, when it exists, sees every workspace.
ALTER TABLE "evaluator_calibrations" ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
ALTER TABLE "evaluator_calibrations" FORCE ROW LEVEL SECURITY;
--> statement-breakpoint
CREATE POLICY "evaluator_calibrations_workspace_isolation" ON "evaluator_calibrations"
  USING      (workspace_id = current_setting('app.workspace_id', true))
  WITH CHECK (workspace_id = current_setting('app.workspace_id', true));
--> statement-breakpoint
DO $$
BEGIN
    IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'looptrace_worker') THEN
        CREATE POLICY "evaluator_calibrations_worker_cross_workspace" ON "evaluator_calibrations"
          TO looptrace_worker USING (true) WITH CHECK (true);
    END IF;
END $$;

-- How a calibration run paired a trace with several ground truth labels, and how many verdicts each
-- rule paired (#86). Additive: two columns. Runs stored before this were `single`, so the default
-- states what they did; their counts were never kept, so `paired_by` stays null for them.
ALTER TABLE "evaluator_calibrations" ADD COLUMN "truth_resolution" text DEFAULT 'single' NOT NULL;--> statement-breakpoint
ALTER TABLE "evaluator_calibrations" ADD COLUMN "paired_by" jsonb;

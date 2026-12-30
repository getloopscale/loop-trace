-- A monitor may watch only the traces that carry given span attribute values (#115). Existing
-- monitors get an empty filter, which watches every trace as before, and the filter joins the
-- dedup key so the same guard over another agent version is a monitor of its own.
ALTER TABLE "monitors" DROP CONSTRAINT "monitors_workspace_id_dedup_uq";--> statement-breakpoint
ALTER TABLE "monitors" ADD COLUMN "filter" jsonb DEFAULT '[]'::jsonb NOT NULL;--> statement-breakpoint
ALTER TABLE "monitors" ADD CONSTRAINT "monitors_workspace_id_dedup_uq" UNIQUE NULLS NOT DISTINCT("workspace_id","evaluator_id","operator","threshold","label_value","filter");
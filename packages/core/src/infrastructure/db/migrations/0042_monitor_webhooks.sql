-- Monitor breaches delivered to a signed webhook (#71), and rate monitors over the last N
-- evaluated traces. Additive: new nullable or defaulted columns and one new table.
--
-- The snapshot of this migration is generated from the schema, so it also records two
-- changes earlier migrations made by hand without a snapshot: the rename of `guards` to
-- `monitors` (0030, 0031) and `spans_prompt_resolve_idx` (0032).

-- When a verdict was written. Existing rows read as written now, which is the earliest a
-- monitor armed after this migration could have seen them.
ALTER TABLE "span_evaluations" ADD COLUMN "evaluated_at" timestamp with time zone DEFAULT now() NOT NULL;
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "span_evaluations_workspace_name_evaluated_idx" ON "span_evaluations" USING btree ("workspace_id","name","evaluated_at");
--> statement-breakpoint
ALTER TABLE "monitors" ADD COLUMN "severity" text DEFAULT 'warning' NOT NULL;
--> statement-breakpoint
ALTER TABLE "monitors" ADD COLUMN "window_size" integer;
--> statement-breakpoint
ALTER TABLE "monitors" ADD COLUMN "rate_threshold" double precision;
--> statement-breakpoint
ALTER TABLE "monitors" ADD COLUMN "webhook_url" text;
--> statement-breakpoint
ALTER TABLE "monitors" ADD COLUMN "webhook_secret" text;
--> statement-breakpoint
ALTER TABLE "monitors" ADD COLUMN "webhook_armed_at" timestamp with time zone;
--> statement-breakpoint
ALTER TABLE "monitors" ADD COLUMN "alert_state" text DEFAULT 'ok' NOT NULL;
--> statement-breakpoint
ALTER TABLE "monitors" ADD COLUMN "alert_seq" integer DEFAULT 0 NOT NULL;
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS "monitor_webhook_deliveries" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"workspace_id" text DEFAULT 'default' NOT NULL,
	"monitor_id" uuid NOT NULL,
	"event_type" text NOT NULL,
	"dedup_key" text NOT NULL,
	"payload" jsonb NOT NULL,
	"status" text DEFAULT 'pending' NOT NULL,
	"attempts" integer DEFAULT 0 NOT NULL,
	"next_attempt_at" timestamp with time zone DEFAULT now() NOT NULL,
	"claimed_at" timestamp with time zone,
	"last_response_status" integer,
	"last_error" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"completed_at" timestamp with time zone,
	CONSTRAINT "monitor_webhook_deliveries_dedup_uq" UNIQUE("workspace_id","monitor_id","dedup_key"),
	CONSTRAINT "monitor_webhook_deliveries_status_ck" CHECK ("monitor_webhook_deliveries"."status" IN ('pending', 'delivering', 'delivered', 'failed'))
);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "monitor_webhook_deliveries_due_idx" ON "monitor_webhook_deliveries" USING btree ("next_attempt_at") WHERE "monitor_webhook_deliveries"."status" IN ('pending', 'delivering');
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "monitor_webhook_deliveries_monitor_idx" ON "monitor_webhook_deliveries" USING btree ("workspace_id","monitor_id","created_at");
--> statement-breakpoint
-- The same fail-closed isolation every workspace table has (0033), and the cross-workspace
-- policy of looptrace_worker when the role exists. ensureWorkerPolicies adds the latter at
-- boot when the role is created later.
ALTER TABLE "monitor_webhook_deliveries" ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
ALTER TABLE "monitor_webhook_deliveries" FORCE ROW LEVEL SECURITY;
--> statement-breakpoint
DROP POLICY IF EXISTS "monitor_webhook_deliveries_workspace_isolation" ON "monitor_webhook_deliveries";
--> statement-breakpoint
CREATE POLICY "monitor_webhook_deliveries_workspace_isolation" ON "monitor_webhook_deliveries"
  USING      (workspace_id = current_setting('app.workspace_id', true))
  WITH CHECK (workspace_id = current_setting('app.workspace_id', true));
--> statement-breakpoint
DO $$
BEGIN
    IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'looptrace_worker') THEN
        DROP POLICY IF EXISTS "monitor_webhook_deliveries_worker_cross_workspace" ON "monitor_webhook_deliveries";
        CREATE POLICY "monitor_webhook_deliveries_worker_cross_workspace" ON "monitor_webhook_deliveries"
          TO looptrace_worker USING (true) WITH CHECK (true);
    END IF;
END $$;

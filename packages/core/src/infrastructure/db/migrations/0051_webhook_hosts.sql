-- The hosts a workspace's monitor webhooks may reach (#119). A webhook now reaches only a host its
-- workspace allowed through /v1/webhook-hosts or one LOOPTRACE_WEBHOOK_ALLOWED_HOSTS names.
CREATE TABLE "webhook_hosts" (
	"workspace_id" text DEFAULT 'default' NOT NULL,
	"host" text NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "webhook_hosts_workspace_id_host_pk" PRIMARY KEY("workspace_id","host")
);
--> statement-breakpoint
-- Every host a monitor of the workspace already sends to is allowed for that workspace, so no
-- delivery that worked before this migration stops. The URL was checked when the monitor was
-- saved, and the address checks still run before every send. The host is taken as the URL parser
-- reads it: after the scheme and any credentials, up to the port, path, query or fragment,
-- lowercase and without the brackets of an IPv6 literal.
INSERT INTO "webhook_hosts" ("workspace_id", "host")
SELECT DISTINCT m.workspace_id, h.host
  FROM "monitors" m
 CROSS JOIN LATERAL (
   SELECT btrim(lower(substring(m.webhook_url FROM '^[A-Za-z][A-Za-z0-9+.-]*://(?:[^/?#@]*@)?(\[[^]]*\]|[^/?#:]+)')), '[]') AS host
 ) h
 WHERE m.webhook_url IS NOT NULL AND h.host IS NOT NULL AND h.host <> ''
ON CONFLICT DO NOTHING;
--> statement-breakpoint
-- The same fail-closed isolation every workspace table has (0033), and the cross-workspace
-- policy of looptrace_worker when the role exists: the monitor-alert daemon reads every
-- workspace's hosts. ensureWorkerPolicies adds the latter at boot when the role is created later.
ALTER TABLE "webhook_hosts" ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
ALTER TABLE "webhook_hosts" FORCE ROW LEVEL SECURITY;
--> statement-breakpoint
DROP POLICY IF EXISTS "webhook_hosts_workspace_isolation" ON "webhook_hosts";
--> statement-breakpoint
CREATE POLICY "webhook_hosts_workspace_isolation" ON "webhook_hosts"
  USING      (workspace_id = current_setting('app.workspace_id', true))
  WITH CHECK (workspace_id = current_setting('app.workspace_id', true));
--> statement-breakpoint
DO $$
BEGIN
    IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'looptrace_worker') THEN
        DROP POLICY IF EXISTS "webhook_hosts_worker_cross_workspace" ON "webhook_hosts";
        CREATE POLICY "webhook_hosts_worker_cross_workspace" ON "webhook_hosts"
          TO looptrace_worker USING (true) WITH CHECK (true);
    END IF;
END $$;

-- `spans` becomes a table partitioned by RANGE on `ingested_at`.
--
-- WHY. Spans grow with agent executions and nothing bounded the table. Retention removed
-- them with one DELETE over every stale trace, which writes each removed row to the WAL and
-- leaves the space to vacuum. With time partitions, retention drops a whole partition.
--
-- HOW THE EXISTING ROWS MOVE. They do not. The table that exists today is renamed to
-- `spans_legacy` and attached as the partition for everything ingested before the next
-- 00:00 UTC, with its indexes reused. What this costs on a table with data is one scan to
-- validate the bound and one build of the new primary key index, both under the exclusive
-- lock the rename takes: ingestion and reads of spans wait for that long. A table with no
-- rows is dropped instead of attached.
--
-- THE PRIMARY KEY CHANGES. PostgreSQL requires a unique index on a partitioned table to
-- contain the partition key, so the key is now (workspace_id, span_id, ingested_at). It no
-- longer says that a span id appears once in a workspace: `ingested_at` differs on every
-- insert. The ingest path keeps that property by looking the ids up before it inserts
-- (observability/trace-read-repository.ts). The previous release's
-- `ON CONFLICT (workspace_id, span_id)` has no index to name after this migration and fails,
-- so the old and the new server must not ingest against the same database.
--
-- `spans_default` takes any row no other partition accepts, so an insert never fails for a
-- missing partition. The partitions for the time ahead are created by the server
-- (span-partitions.ts): this image ships neither pg_partman nor pg_cron.
--
-- Row security is per table, and the policies of a partitioned table apply only to
-- statements that name it. Every partition therefore carries the same forced policy, so
-- naming a partition directly is as confined as naming `spans`.

ALTER TABLE "spans" RENAME TO "spans_legacy";--> statement-breakpoint
ALTER TABLE "spans_legacy" DROP CONSTRAINT "spans_workspace_id_span_id_pk";--> statement-breakpoint
ALTER INDEX "spans_workspace_id_idx" RENAME TO "spans_legacy_workspace_id_idx";--> statement-breakpoint
ALTER INDEX "spans_trace_id_idx" RENAME TO "spans_legacy_trace_id_idx";--> statement-breakpoint
ALTER INDEX "spans_parent_span_id_idx" RENAME TO "spans_legacy_parent_span_id_idx";--> statement-breakpoint
ALTER INDEX "spans_tool_name_idx" RENAME TO "spans_legacy_tool_name_idx";--> statement-breakpoint
ALTER INDEX "spans_model_idx" RENAME TO "spans_legacy_model_idx";--> statement-breakpoint
ALTER INDEX "spans_ingested_at_idx" RENAME TO "spans_legacy_ingested_at_idx";--> statement-breakpoint
ALTER INDEX "spans_workspace_ingested_idx" RENAME TO "spans_legacy_workspace_ingested_idx";--> statement-breakpoint
ALTER INDEX "spans_search_tsv_gin_idx" RENAME TO "spans_legacy_search_tsv_gin_idx";--> statement-breakpoint
ALTER INDEX "spans_prompt_resolve_idx" RENAME TO "spans_legacy_prompt_resolve_idx";--> statement-breakpoint

CREATE TABLE "spans" (
    LIKE "spans_legacy" INCLUDING DEFAULTS INCLUDING GENERATED INCLUDING STORAGE INCLUDING COMPRESSION
) PARTITION BY RANGE ("ingested_at");--> statement-breakpoint

CREATE TABLE "spans_default" PARTITION OF "spans" DEFAULT;--> statement-breakpoint

-- Whoever could use the table before can use it now. Privileges are checked on the table a
-- statement names, so the partitions need none of their own.
DO $$
DECLARE
    g record;
BEGIN
    FOR g IN
        SELECT grantee, privilege_type, is_grantable
        FROM information_schema.role_table_grants
        WHERE table_schema = 'public' AND table_name = 'spans_legacy'
          AND grantee <> (SELECT tableowner FROM pg_tables WHERE schemaname = 'public' AND tablename = 'spans_legacy')
    LOOP
        EXECUTE format(
            'GRANT %s ON public.spans TO %s%s',
            g.privilege_type,
            CASE WHEN g.grantee = 'PUBLIC' THEN 'PUBLIC' ELSE quote_ident(g.grantee) END,
            CASE WHEN g.is_grantable = 'YES' THEN ' WITH GRANT OPTION' ELSE '' END
        );
    END LOOP;
END $$;
--> statement-breakpoint

-- The owner must see every row to find the newest one, and forced row security hides them
-- from a session with no workspace. It is forced again by the block that sets the policies.
ALTER TABLE "spans_legacy" NO FORCE ROW LEVEL SECURITY;--> statement-breakpoint

DO $$
DECLARE
    newest      timestamptz;
    upper_bound timestamptz;
BEGIN
    SELECT max(ingested_at) INTO newest FROM public.spans_legacy;
    IF newest IS NULL THEN
        DROP TABLE public.spans_legacy;
        RETURN;
    END IF;
    -- The next 00:00 UTC after the newest row, or after now when every row is older.
    upper_bound := (date_trunc('day', greatest(newest, now()) AT TIME ZONE 'UTC') + interval '1 day')
                   AT TIME ZONE 'UTC';
    EXECUTE format(
        'ALTER TABLE public.spans ATTACH PARTITION public.spans_legacy FOR VALUES FROM (MINVALUE) TO (%L)',
        upper_bound
    );
END $$;
--> statement-breakpoint

-- On `spans_legacy` each of these finds the index it already has and adopts it; only the
-- primary key is built.
ALTER TABLE "spans" ADD CONSTRAINT "spans_workspace_id_span_id_ingested_at_pk" PRIMARY KEY ("workspace_id", "span_id", "ingested_at");--> statement-breakpoint
CREATE INDEX "spans_workspace_id_idx" ON "spans" USING btree ("workspace_id");--> statement-breakpoint
CREATE INDEX "spans_trace_id_idx" ON "spans" USING btree ("trace_id");--> statement-breakpoint
CREATE INDEX "spans_parent_span_id_idx" ON "spans" USING btree ("parent_span_id");--> statement-breakpoint
CREATE INDEX "spans_tool_name_idx" ON "spans" USING btree ("tool_name");--> statement-breakpoint
CREATE INDEX "spans_model_idx" ON "spans" USING btree ("model");--> statement-breakpoint
CREATE INDEX "spans_ingested_at_idx" ON "spans" USING btree ("ingested_at");--> statement-breakpoint
CREATE INDEX "spans_workspace_ingested_idx" ON "spans" USING btree ("workspace_id", "ingested_at");--> statement-breakpoint
CREATE INDEX "spans_search_tsv_gin_idx" ON "spans" USING gin ("search_tsv");--> statement-breakpoint
CREATE INDEX "spans_prompt_resolve_idx"
    ON "spans" USING btree (("attributes"->>'prompt.id'), "workspace_id", "ingested_at")
    WHERE "name" = 'prompt.resolve';--> statement-breakpoint

-- Forced row security and the policies of migration 0033, on the partitioned table and on
-- every partition that exists now.
DO $$
DECLARE
    t          text;
    has_worker boolean;
BEGIN
    SELECT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'looptrace_worker') INTO has_worker;

    FOR t IN
        SELECT 'spans'
        UNION ALL
        SELECT c.relname::text
        FROM pg_inherits i
        JOIN pg_class c ON c.oid = i.inhrelid
        WHERE i.inhparent = 'public.spans'::regclass
    LOOP
        EXECUTE format('ALTER TABLE public.%I ENABLE ROW LEVEL SECURITY', t);
        EXECUTE format('ALTER TABLE public.%I FORCE ROW LEVEL SECURITY', t);

        EXECUTE format('DROP POLICY IF EXISTS %I ON public.%I', 'spans_workspace_isolation', t);
        EXECUTE format($f$
            CREATE POLICY %I ON public.%I
              USING      (workspace_id = current_setting('app.workspace_id', true))
              WITH CHECK (workspace_id = current_setting('app.workspace_id', true))
        $f$, 'spans_workspace_isolation', t);

        EXECUTE format('DROP POLICY IF EXISTS %I ON public.%I', 'spans_worker_cross_workspace', t);
        IF has_worker THEN
            EXECUTE format($f$
                CREATE POLICY %I ON public.%I
                  TO looptrace_worker
                  USING (true) WITH CHECK (true)
            $f$, 'spans_worker_cross_workspace', t);
        END IF;
    END LOOP;
END $$;

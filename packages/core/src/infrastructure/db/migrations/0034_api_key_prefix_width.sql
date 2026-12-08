-- key_prefix is the masked form of an API key shown in lists: the product prefix plus the first
-- two characters of the random part. The column held 12 characters and `looptrace_live_` has 15,
-- so every key stored `looptrace_li`. The width leaves room for the prefix to change again.
--
-- Rows written before this migration keep the truncated text: the secret is stored only as a
-- hash, so the missing characters cannot be recovered.
-- A database migrated by v0.69.1 still has the keys table under its former name: 0016 was edited
-- in place when the product was renamed, and nothing renamed the table afterwards (#40). Rename it
-- and its indexes (the unique constraint follows its index) before touching the column. A database
-- created after the rename has no legacy table, and this block does nothing there.
DO $$
BEGIN
  IF to_regclass('loopscale_api_keys') IS NOT NULL AND to_regclass('looptrace_api_keys') IS NULL THEN
    ALTER TABLE "loopscale_api_keys" RENAME TO "looptrace_api_keys";
    ALTER INDEX IF EXISTS "loopscale_api_keys_pkey" RENAME TO "looptrace_api_keys_pkey";
    ALTER INDEX IF EXISTS "loopscale_api_keys_key_hash_uq" RENAME TO "looptrace_api_keys_key_hash_uq";
    ALTER INDEX IF EXISTS "loopscale_api_keys_subject_tenant_idx" RENAME TO "looptrace_api_keys_subject_tenant_idx";
    ALTER INDEX IF EXISTS "loopscale_api_keys_workspace_id_idx" RENAME TO "looptrace_api_keys_workspace_id_idx";
  END IF;
END
$$;
--> statement-breakpoint
ALTER TABLE "looptrace_api_keys" ALTER COLUMN "key_prefix" SET DATA TYPE varchar(32);

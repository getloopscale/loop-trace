-- key_prefix is the masked form of an API key shown in lists: the product prefix plus the first
-- two characters of the random part. The column held 12 characters and `looptrace_live_` has 15,
-- so every key stored `looptrace_li`. The width leaves room for the prefix to change again.
--
-- Rows written before this migration keep the truncated text: the secret is stored only as a
-- hash, so the missing characters cannot be recovered.
ALTER TABLE "looptrace_api_keys" ALTER COLUMN "key_prefix" SET DATA TYPE varchar(32);

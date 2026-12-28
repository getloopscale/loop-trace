-- The hash of the prompt a judge was given, on each verdict LoopTrace's own judge writes (#77): an
-- llm_judge or an LLM metric of the built-in catalog. Additive: one nullable column. Verdicts
-- written before this, and those of rules, deterministic metrics and ingested evals, keep null.
ALTER TABLE "span_evaluations" ADD COLUMN "prompt_hash" text;

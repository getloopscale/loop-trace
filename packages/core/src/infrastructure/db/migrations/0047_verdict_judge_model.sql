-- The model the judge behind a verdict called (#105), so a list of an evaluator's verdicts says which
-- judge wrote each one. Additive: one nullable column. Verdicts written before this, and those of
-- rules, deterministic metrics and ingested evals, keep null.
ALTER TABLE "span_evaluations" ADD COLUMN "judge_model" text;

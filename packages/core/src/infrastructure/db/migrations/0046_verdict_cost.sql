-- What the provider call that wrote a verdict cost, in USD: a decisions evaluator records the price
-- of the input tokens its answer reported. Additive: one nullable column. Every verdict written
-- before this, and every verdict of another kind, keeps null.
ALTER TABLE "span_evaluations" ADD COLUMN "cost_usd" double precision;

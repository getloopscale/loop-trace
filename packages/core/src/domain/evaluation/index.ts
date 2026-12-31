// M123 evaluation feature-subdir barrel — re-exports this subdir's domain modules.
// The root barrel (../../index.ts) imports members directly (not through this
// barrel) to avoid a barrel<->member cycle; this seam is for grouped consumers.
export * from "./evaluator.js";
export * from "./evaluator-engine.js";
export * from "./evaluator-config.js";
export * from "./evaluator-repository.js";
export * from "./evaluation.js";
export * from "./experiment.js";
export * from "./experiment-engine.js";
export * from "./paired-comparison.js";
export * from "./held-out-draw.js";
export * from "./labeling-queue.js";
export * from "./llm-judge.js";
export * from "./calibration.js";
export * from "./evaluation-list.js";
export * from "./judge-endpoint.js";
export * from "./judge-key-policy.js";
export * from "./decisions.js";
export * from "./dataset.js";
export * from "./copilot.js";
export * from "./copilot-feedback.js";
export * from "./advanced-responses.js";
export * from "./monitor-webhook.js";
// #123: the clause schema of an evaluator filter, for the edit body `packages/api` declares at load.
export { traceFilterClauseSchema } from "./trace-filter.js";
// The eval harness, named one by one: `scripts/run-eval.mjs` imports it from here, so the
// gate starts without loading the database layer the root barrel pulls in (#3).
export { parseEvalDataset, SHIPPED_DATASET_PATH, type EvalDataset, type EvalExample, type EvalSplit } from "./eval-dataset.js";
export { runEvalDataset, RegressionError, type EvalRunResult, type ExampleResult } from "./eval-runner.js";
// #78 — synthetic cases from traces, and the redaction their stored text goes through.
export * from "./secret-redaction.js";
export * from "./synthetic-cases.js";

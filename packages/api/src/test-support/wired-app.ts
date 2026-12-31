/**
 * The app with every route family mounted over stores whose every method answers one value, for the tests
 * that drive or document every route (#120, #125).
 */
import type { SpanRepository } from "@looptrace/core";
import { SyntheticCaseJobRegistry } from "@looptrace/core/evaluation";

import { createApp } from "../server/app.js";
import type { CopilotApiDeps } from "../server/handlers/copilot.js";
import type { EvaluatorApiDeps } from "../server/handlers/evaluators.js";
import type { ExperimentApiDeps } from "../server/handlers/experiment.js";
import type { ReplayApiDeps } from "../server/handlers/replay.js";
import type { SessionCoherenceApiDeps } from "../server/routes/session-coherence-routes.js";

/** A store whose every method answers `value`. */
const store = <T>(value: unknown): T => new Proxy({}, { get: () => async () => value }) as T;

/** Every route family, each store answering `found`. */
export function wiredApp(found: unknown) {
  const repo = store<SpanRepository>(found);
  const limiter = { tryAcquire: () => true, retryAfterSeconds: () => 1 };
  const chat = { ask: async () => "answer", run: async () => ({ content: "", promptTokens: 0, completionTokens: 0, totalTokens: 0, model: "m" }) };
  const evaluators = {
    repo: store(found),
    engine: { evaluatorRepo: store(found), spanRepo: repo, judge: null, backfillMax: 1 },
    runJobs: { create: () => ({}), get: () => null },
    limiter,
    calibrations: store(found),
    evaluations: store([]),
  } as unknown as EvaluatorApiDeps;
  const copilot = { spanRepo: repo, chat, limiter } as unknown as CopilotApiDeps;
  const replay = { spanRepo: repo, chat, limiter } as unknown as ReplayApiDeps;
  const experiment = { spanRepo: repo, evaluatorRepo: store([]), chat, limiter } as unknown as ExperimentApiDeps;
  const sessionCoherence = {
    judge: store(null),
    getTraces: async () => null,
    getCached: async () => null,
    saveVerdict: async () => undefined,
    limiter,
  } as unknown as SessionCoherenceApiDeps;
  const synthetic = { registry: new SyntheticCaseJobRegistry(), model: null, limiter };
  return createApp(repo, undefined, {}, evaluators, copilot, replay, experiment, undefined, undefined, sessionCoherence, synthetic);
}

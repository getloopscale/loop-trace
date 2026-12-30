/**
 * The app with every optional route family mounted, over repositories that answer nothing. Route
 * mounting never calls a repository, so tests that read `app.routes` (the guard enumeration, the
 * OpenAPI coverage) see the whole public surface the composition root mounts.
 */
import type { AuthVerifier, Principal, SpanRepository } from "@looptrace/core";

import { createApp } from "../app.js";
import type { CopilotApiDeps } from "../handlers/copilot.js";
import type { EvaluatorApiDeps } from "../handlers/evaluators.js";
import type { ExperimentApiDeps } from "../handlers/experiment.js";
import type { ReplayApiDeps } from "../handlers/replay.js";
import type { SessionCoherenceApiDeps } from "../routes/session-coherence-routes.js";

function nothing<T>(): T {
  return new Proxy({}, { get: () => async () => null }) as T;
}

function verifier(): AuthVerifier {
  const principal: Principal = {
    workspaceId: "ws-audit",
    userId: "u-audit",
    role: "member",
    scopes: ["observability:read", "observability:write", "observability:delete"],
  };
  return { resolvePrincipal: async () => principal, verify: async () => true };
}

export function buildFullApp(): ReturnType<typeof createApp> {
  const repo = new Proxy({}, { get: () => async () => ({ traces: [] }) }) as SpanRepository;
  const limiter = { tryAcquire: () => true };
  const evaluatorDeps = {
    repo: nothing(),
    engine: { evaluatorRepo: nothing(), spanRepo: repo, judge: null, backfillMax: 1 },
  } as unknown as EvaluatorApiDeps;
  const copilotDeps = { spanRepo: repo, chat: null, limiter } as unknown as CopilotApiDeps;
  const replayDeps = { spanRepo: repo, chat: null, limiter } as unknown as ReplayApiDeps;
  const experimentDeps = {
    spanRepo: repo,
    evaluatorRepo: { listEvaluators: async () => [] },
    chat: null,
    limiter,
  } as unknown as ExperimentApiDeps;
  const sessionCoherenceDeps = { judge: null, getTraces: async () => null } as unknown as SessionCoherenceApiDeps;
  return createApp(
    repo,
    undefined,
    { verifier: verifier(), requireCredential: true },
    evaluatorDeps,
    copilotDeps,
    replayDeps,
    experimentDeps,
    undefined,
    undefined,
    sessionCoherenceDeps,
  );
}

/**
 * #78 — synthetic evaluation cases generated from production traces. `POST` starts an async job over a
 * dataset and answers 202 with it; `GET` reads the job back. Per-verb scope, workspace from the
 * Principal (never the body or the path). The job itself lives in `@looptrace/core/evaluation`.
 */
import type { Hono } from "hono";

import {
  type DatasetRepository,
  type RateLimiter,
  type TraceReadRepository,
  apiError,
  zodFieldErrors,
} from "@looptrace/core";
import {
  FixedSplitRefusedError,
  SyntheticCaseJobRegistry,
  assertGeneratedSplit,
  runSyntheticCaseJob,
  syntheticCasesRequestSchema,
  toSyntheticCaseJobView,
} from "@looptrace/core/evaluation";
import type { ChatClient } from "@looptrace/core/provider";

import { getPrincipal, requireScopeOnPrincipal } from "../auth/middleware.js";
import { contract } from "../route-contract.js";
import { bodyLimit413, DEFAULT_ADVANCED_MAX_BYTES } from "../body-caps.js";
import { syntheticJobsRateLimited, syntheticJobsStarted } from "../metrics.js";

/** What the synthetic-case routes need from the composition root. */
export interface SyntheticCaseApiDeps {
  registry: SyntheticCaseJobRegistry;
  /** The model that writes the variations (the server's `LOOPTRACE_JUDGE_*` provider); null: none. */
  model: ChatClient | null;
  /** Per-workspace guard on job starts, since each job calls the model up to its count. */
  limiter?: RateLimiter;
  now?: () => number;
}

export function registerSyntheticCaseRoutes(
  app: Hono,
  repo: TraceReadRepository & DatasetRepository,
  deps: SyntheticCaseApiDeps,
): void {
  app.post(
    "/v1/datasets/:datasetId/synthetic-jobs",
    bodyLimit413(DEFAULT_ADVANCED_MAX_BYTES),
    requireScopeOnPrincipal("observability:write"),
    contract({ body: { kind: "json", name: "SyntheticCasesRequestBody", schema: syntheticCasesRequestSchema } }),
    async (c) => {
      const ws = getPrincipal(c).workspaceId;
      let body: unknown;
      try {
        body = await c.req.json();
      } catch {
        return c.json(apiError("INVALID_BODY", "invalid json body"), 400);
      }
      const parsed = syntheticCasesRequestSchema.safeParse(body);
      if (!parsed.success) {
        return c.json(apiError("INVALID_BODY", "invalid synthetic job", zodFieldErrors(parsed.error)), 400);
      }
      const request = parsed.data;
      try {
        assertGeneratedSplit(request.split);
      } catch (err) {
        if (err instanceof FixedSplitRefusedError) return c.json(apiError(err.code, err.message), 400);
        throw err;
      }
      const datasetId = c.req.param("datasetId");
      const dataset = await repo.getDataset(datasetId, ws);
      if (dataset === null) return c.json(apiError("DATASET_NOT_FOUND", "not found"), 404);
      if (deps.limiter) {
        const nowMs = (deps.now ?? Date.now)();
        if (!deps.limiter.tryAcquire(ws, nowMs)) {
          syntheticJobsRateLimited.add(1);
          c.header("Retry-After", String(deps.limiter.retryAfterSeconds(ws, nowMs)));
          return c.json(apiError("RATE_LIMITED", "synthetic job rate limit exceeded"), 429);
        }
      }
      syntheticJobsStarted.add(1);
      const job = deps.registry.create(ws, dataset.id, request.split, request.count);
      // The queued view is taken before the runner starts: it flips the shared job to running on its
      // first line. Fire-and-forget: the runner records every failure on the job and never throws.
      const queued = toSyntheticCaseJobView(job);
      void runSyntheticCaseJob(deps.registry, job.id, dataset.id, request, ws, {
        traces: repo,
        datasets: repo,
        model: deps.model,
      });
      return c.json(queued, 202);
    },
  );

  app.get("/v1/datasets/:datasetId/synthetic-jobs/:jobId", requireScopeOnPrincipal("observability:read"), contract({}), (c) => {
    const job = deps.registry.get(getPrincipal(c).workspaceId, c.req.param("jobId"));
    if (job === null || job.datasetId !== c.req.param("datasetId")) {
      return c.json(apiError("SYNTHETIC_JOB_NOT_FOUND", "not found"), 404);
    }
    return c.json(toSyntheticCaseJobView(job), 200);
  });
}

/**
 * M64 — experiment-run routes. Per-verb scope (the CWE-441 second half): `observability:write` for the
 * create-run (a billable provider orchestration) and an external run's results and finish,
 * `observability:read` for list/get/compare/paired-comparison. The
 * workspace is always the resolved Principal's (never the body). Mirrors `dataset-routes.ts`.
 */
import type { Hono } from "hono";
import { z } from "zod";

import { experimentRunCreateBodySchema, externalItemResultsBodySchema } from "@looptrace/core";

import { requireScopeOnPrincipal } from "../auth/middleware.js";
import { contract } from "../route-contract.js";
import {
  createExperimentRunHandler,
  listExperimentRunsHandler,
  getExperimentRunHandler,
  compareExperimentRunsHandler,
  postExternalRunItemsHandler,
  finishExternalRunHandler,
  pairedComparisonHandler,
  type ExperimentApiDeps,
} from "../handlers/experiment.js";
import { bodyLimit413, EXPERIMENT_MAX_BYTES, EXPERIMENT_RESULTS_MAX_BYTES } from "../body-caps.js"; // M118 (D1): pre-parse 413 cap

const margin = (metric: string) => z.number().min(0).optional().describe(`How much worse ${metric} may be and still count as no regression.`);

const pairedComparisonQuery = z.object({
  baseline: z.string().describe("The baseline run id."),
  candidate: z.string().describe("The candidate run id."),
  passRateMargin: margin("the pass rate"),
  scoreMargin: margin("the score"),
  costMargin: margin("the cost"),
  latencyMargin: margin("the latency"),
});

export function registerExperimentRoutes(app: Hono, deps: ExperimentApiDeps): void {
  app.post("/v1/experiment-runs", bodyLimit413(EXPERIMENT_MAX_BYTES), requireScopeOnPrincipal("observability:write"), contract({ body: { kind: "json", name: "ExperimentRunCreateBody", schema: experimentRunCreateBodySchema } }), (c) => createExperimentRunHandler(c, deps));
  app.get("/v1/experiment-runs", requireScopeOnPrincipal("observability:read"), contract({ query: z.object({ datasetId: z.string().optional().describe("Only runs over this dataset.") }) }), (c) => listExperimentRunsHandler(c, deps));
  // compare must be registered BEFORE the :runId param route so "/compare" is not captured as a run id.
  app.get("/v1/experiment-runs/compare", requireScopeOnPrincipal("observability:read"), contract({ query: z.object({ ids: z.string().describe("Two to five run ids, comma separated.") }) }), (c) => compareExperimentRunsHandler(c, deps));
  app.get("/v1/experiment-runs/paired-comparison", requireScopeOnPrincipal("observability:read"), contract({ query: pairedComparisonQuery }), (c) => pairedComparisonHandler(c, deps));
  // #73: an external run's results and its end. Writes, like the create.
  app.post("/v1/experiment-runs/:runId/items", bodyLimit413(EXPERIMENT_RESULTS_MAX_BYTES), requireScopeOnPrincipal("observability:write"), contract({ body: { kind: "json", name: "ExternalItemResultsBody", schema: externalItemResultsBodySchema } }), (c) => postExternalRunItemsHandler(c, deps));
  app.post("/v1/experiment-runs/:runId/finish", requireScopeOnPrincipal("observability:write"), contract({ body: { kind: "none" } }), (c) => finishExternalRunHandler(c, deps));
  app.get("/v1/experiment-runs/:runId", requireScopeOnPrincipal("observability:read"), contract({}), (c) => getExperimentRunHandler(c, deps));
}

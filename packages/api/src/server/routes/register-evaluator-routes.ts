/**
 * M121 (D3) — evaluator/monitor route registration, split out of the history-named
 * `register-extra-routes.ts` into a single-responsibility registrar (SRP). Behavior-preserving move:
 * the surface mounts only when its deps are wired by the composition root; per-verb scope +
 * workspace-from-Principal are unchanged.
 */
import type { Context, Hono, MiddlewareHandler } from "hono";
import { z } from "zod";

import { calibrationRequestSchema, evaluatorSchema, monitorSchema } from "@looptrace/core";

import { requireScopeOnPrincipal } from "../auth/middleware.js";
import { contract } from "../route-contract.js";
import {
  type EvaluatorApiDeps,
  createEvaluatorHandler,
  listEvaluatorsHandler,
  getEvaluatorHandler,
  updateEvaluatorHandler,
  evaluatorUpdateSchema,
  deleteEvaluatorHandler,
  runEvaluatorHandler,
  getEvaluatorRunJobHandler,
  createMonitorHandler,
  listMonitorsHandler,
  deleteMonitorHandler,
  monitorBreachesHandler,
  monitorBreachWindowHandler,
  monitorDeliveriesHandler,
} from "../handlers/evaluators.js";
import { createCalibrationHandler, listCalibrationsHandler } from "../handlers/calibrations.js";
import { listEvaluationsHandler } from "../handlers/evaluations.js";
// M118 (D1) — pre-parse bodyLimit 413 caps on every buffering write route (reuse each route's cap).
import { bodyLimit413, EVALUATOR_MAX_BYTES } from "../body-caps.js";

const NO_BODY = contract({ body: { kind: "none" } });
const READ = contract({});

/** `POST /v1/evaluators/:id/run`: which traces to score, all optional (`runEvaluatorHandler`). */
const evaluatorRunBodySchema = z.object({
  traceIds: z.array(z.string()).optional().describe("Score only these traces."),
  limit: z.number().int().positive().optional().describe("Score at most this many traces."),
});

/** The query of `GET /v1/evaluators/:id/evaluations` (`evaluationListQuerySchema` validates it). */
const evaluationListQuery = z.object({
  from: z.string().describe("Start of the period, inclusive (ISO 8601 with offset)."),
  to: z.string().describe("End of the period, exclusive (ISO 8601 with offset)."),
  label: z.string().optional().describe("Only verdicts with this label."),
  cursor: z.string().optional().describe("The nextCursor of the previous page."),
  limit: z.number().int().min(1).optional().describe("Verdicts per page."),
});

const breachWindowQuery = z.object({
  window: z.number().int().positive().describe("The window, in seconds."),
});

export function registerEvaluatorRoutes(app: Hono, evaluators?: EvaluatorApiDeps): void {
  // M36: online-evaluators surface. Per-verb scope; workspace from the Principal.
  if (evaluators !== undefined) {
    const ev = evaluators;
    app.post("/v1/evaluators", bodyLimit413(EVALUATOR_MAX_BYTES), contract({ body: { kind: "json", name: "EvaluatorCreateBody", schema: evaluatorSchema } }), requireScopeOnPrincipal("observability:write"), (c) => createEvaluatorHandler(c, ev));
    app.get("/v1/evaluators", requireScopeOnPrincipal("observability:read"), READ, (c) => listEvaluatorsHandler(c, ev));
    app.get("/v1/evaluators/:id", requireScopeOnPrincipal("observability:read"), READ, (c) => getEvaluatorHandler(c, ev));
    app.put("/v1/evaluators/:id", bodyLimit413(EVALUATOR_MAX_BYTES), requireScopeOnPrincipal("observability:write"), contract({ body: { kind: "json", name: "EvaluatorUpdateBody", schema: evaluatorUpdateSchema } }), (c) => updateEvaluatorHandler(c, ev));
    app.delete("/v1/evaluators/:id", requireScopeOnPrincipal("observability:delete"), NO_BODY, (c) => deleteEvaluatorHandler(c, ev));
    app.post("/v1/evaluators/:id/run", bodyLimit413(EVALUATOR_MAX_BYTES), requireScopeOnPrincipal("observability:write"), contract({ body: { kind: "json", name: "EvaluatorRunBody", schema: evaluatorRunBodySchema } }), (c) => runEvaluatorHandler(c, ev));
    // #74 — calibrate an evaluator against ground truth (a write: it stores the run) and list its runs.
    app.post("/v1/evaluators/:id/calibrations", bodyLimit413(EVALUATOR_MAX_BYTES), requireScopeOnPrincipal("observability:write"), contract({ body: { kind: "json", name: "CalibrationRequestBody", schema: calibrationRequestSchema } }), (c) => createCalibrationHandler(c, ev));
    app.get("/v1/evaluators/:id/calibrations", requireScopeOnPrincipal("observability:read"), READ, (c) => listCalibrationsHandler(c, ev));
    // #105 — the verdicts the evaluator recorded, by period and label, keyset paged.
    app.get("/v1/evaluators/:id/evaluations", requireScopeOnPrincipal("observability:read"), contract({ query: evaluationListQuery }), (c) => listEvaluationsHandler(c, ev));
    // M133 — poll an async evaluator-run job's status/progress (read scope; the run itself is write).
    app.get("/v1/evaluator-run-jobs/:id", requireScopeOnPrincipal("observability:read"), READ, (c) => getEvaluatorRunJobHandler(c, ev));
    // M136 — /v1/monitors is canonical. "Guard" promised request-path enforcement looptrace does
    // not do (and, per the references, should not): GUARDRAIL is a span KIND labelling the inline
    // blocker in the user's own app. A threshold over async verdicts is a Monitor.
    //
    // /v1/guards/* remains mounted as a DEPRECATED ALIAS for one release. The alias points at the
    // SAME handler — never a second implementation, which would drift, and never a 308, which
    // breaks non-redirect-following clients. Removal is scheduled in the release after this one.
    const monitorRoutes: Array<[
      "get" | "post" | "delete",
      string,
      ReturnType<typeof requireScopeOnPrincipal>,
      MiddlewareHandler,
      (c: Context) => Promise<Response>,
    ]> = [
      ["post", "", requireScopeOnPrincipal("observability:write"), contract({ body: { kind: "json", name: "MonitorCreateBody", schema: monitorSchema } }), (c) => createMonitorHandler(c, ev)],
      ["get", "", requireScopeOnPrincipal("observability:read"), READ, (c) => listMonitorsHandler(c, ev)],
      ["delete", "/:id", requireScopeOnPrincipal("observability:delete"), NO_BODY, (c) => deleteMonitorHandler(c, ev)],
      ["get", "/:id/breaches", requireScopeOnPrincipal("observability:read"), READ, (c) => monitorBreachesHandler(c, ev)],
      ["get", "/:id/breach-window", requireScopeOnPrincipal("observability:read"), contract({ query: breachWindowQuery }), (c) => monitorBreachWindowHandler(c, ev)],
      ["get", "/:id/deliveries", requireScopeOnPrincipal("observability:read"), READ, (c) => monitorDeliveriesHandler(c, ev)],
    ];
    // Both prefixes iterate the SAME table, so a route added to one is added to both by
    // construction. A half-aliased surface is worse than none: a consumer's GET keeps working
    // while its POST starts 404ing, surfacing the break at the worst possible moment.
    for (const prefix of ["/v1/monitors", "/v1/guards"]) {
      for (const [verb, suffix, scope, spec, handler] of monitorRoutes) {
        const path = prefix + suffix;
        if (verb === "post") app.post(path, bodyLimit413(EVALUATOR_MAX_BYTES), scope, spec, handler);
        else if (verb === "get") app.get(path, scope, spec, handler);
        else app.delete(path, scope, spec, handler);
      }
    }
  }
}

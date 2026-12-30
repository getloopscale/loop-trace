/**
 * M121 (D3) — copilot "Ask about this step" route registration, split out of the history-named
 * `register-extra-routes.ts` into a single-responsibility registrar (SRP). Behavior-preserving move:
 * the surface mounts only when its deps are wired by the composition root; per-verb scope +
 * workspace-from-Principal are unchanged.
 */
import type { Hono } from "hono";
import { z } from "zod";

import { requireScopeOnPrincipal } from "../auth/middleware.js";
import { type CopilotApiDeps, askHandler, askFeedbackHandler, deleteAskFeedbackHandler } from "../handlers/copilot.js";
// M118 (D1) — pre-parse bodyLimit 413 caps on every buffering write route.
import { bodyLimit413, DEFAULT_ADVANCED_MAX_BYTES } from "../body-caps.js";
import { contract } from "../route-contract.js";

/** A question about the trace, or about one of its spans (`validateQuestion` bounds it). */
const askBodySchema = z.object({
  question: z.string().describe("The question."),
  spanId: z.string().optional().describe("Ask about this span; absent for the whole trace."),
});

/** A thumbs up or down on one copilot answer (`normalizeAskFeedback`). */
const askFeedbackBodySchema = z.object({
  turnId: z.string().describe("The answer's turn id."),
  label: z.enum(["up", "down"]),
  spanId: z.string().optional(),
  question: z.string().optional().describe("The question that was answered."),
});

const askFeedbackDeleteQuery = z.object({ turnId: z.string().describe("The turn whose feedback is removed.") });

export function registerCopilotRoutes(app: Hono, copilot?: CopilotApiDeps): void {
  // M33: "Ask about this step" copilot — read-augmentation (observability:read).
  if (copilot !== undefined) {
    const cp = copilot;
    app.post("/v1/traces/:traceId/ask", bodyLimit413(DEFAULT_ADVANCED_MAX_BYTES), requireScopeOnPrincipal("observability:read"), contract({ body: { kind: "json", name: "AskBody", schema: askBodySchema } }), (c) => askHandler(c, cp));
    // M83: record thumbs feedback on an answer — a WRITE (persists per-tenant), independent of the LLM.
    app.post("/v1/traces/:traceId/ask/feedback", bodyLimit413(DEFAULT_ADVANCED_MAX_BYTES), requireScopeOnPrincipal("observability:write"), contract({ body: { kind: "json", name: "AskFeedbackBody", schema: askFeedbackBodySchema } }), (c) => askFeedbackHandler(c, cp));
    app.delete("/v1/traces/:traceId/ask/feedback", requireScopeOnPrincipal("observability:write"), contract({ body: { kind: "none" }, query: askFeedbackDeleteQuery }), (c) => deleteAskFeedbackHandler(c, cp));
  }
}

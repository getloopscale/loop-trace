/**
 * M121 (D3) — span-replay route registration, split out of the history-named
 * `register-extra-routes.ts` into a single-responsibility registrar (SRP). Behavior-preserving move:
 * the surface mounts only when its deps are wired by the composition root; per-verb scope +
 * workspace-from-Principal are unchanged.
 */
import type { Hono } from "hono";
import { z } from "zod";

import { requireScopeOnPrincipal } from "../auth/middleware.js";
import { type ReplayApiDeps, replayHandler } from "../handlers/replay.js";
// M118 (D1) — pre-parse bodyLimit 413 cap on the buffering write route.
import { bodyLimit413, REPLAY_MAX_BYTES } from "../body-caps.js";
import { contract } from "../route-contract.js";

/** The edited conversation to send again (`parseReplayBody` bounds the sizes). */
const replayBodySchema = z.object({
  messages: z.array(z.object({ role: z.enum(["system", "user", "assistant"]), content: z.string() })).min(1).max(100),
  model: z.string().optional().describe("The model to call; the trace's model when absent."),
  responseSchema: z.record(z.string(), z.unknown()).optional().describe("A JSON schema for structured output."),
});

export function registerReplayRoutes(app: Hono, replay?: ReplayApiDeps): void {
  // M55: span replay — an ephemeral provider call, never a store write (D3); read-augmentation like
  // the copilot ask. The persist path (save-as-dataset) is a separate observability:write route.
  if (replay !== undefined) {
    const rp = replay;
    app.post("/v1/traces/:traceId/replay", bodyLimit413(REPLAY_MAX_BYTES), requireScopeOnPrincipal("observability:read"), contract({ body: { kind: "json", name: "ReplayBody", schema: replayBodySchema } }), (c) => replayHandler(c, rp));
  }
}

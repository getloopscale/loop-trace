import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { SpanRepository } from "@looptrace/core";
import { SyntheticCaseJobRegistry } from "@looptrace/core/evaluation";

import { createApp } from "./app.js";
import type { CopilotApiDeps } from "./handlers/copilot.js";
import type { EvaluatorApiDeps } from "./handlers/evaluators.js";
import type { ExperimentApiDeps } from "./handlers/experiment.js";
import type { ReplayApiDeps } from "./handlers/replay.js";
import type { SessionCoherenceApiDeps } from "./routes/session-coherence-routes.js";
import { documentPath, recordRequestReads, undeclaredReads, type RequestRead } from "../test-support/request-reads.js";

/**
 * #120: the served `/openapi.json` declares what every route reads. Each documented route is driven here
 * while a recorder notes every query parameter its handler asks for and whether it reads a body; the
 * document must list each such parameter and give a `requestBody` to each route that reads one.
 *
 * A handler can stop before a read (a missing row, a refused query), so each route is driven several
 * times: with stores that find nothing and with stores that find something, and with and without every
 * query parameter the document lists for it. Reads the success path makes after a store call are also
 * checked by the guard every suite runs with (`request-shape-guard.setup.ts`).
 */

type Operation = { parameters?: { name: string; in: string; schema?: Record<string, unknown> }[] };

/** A store whose every method answers `value`. */
const store = <T>(value: unknown): T => new Proxy({}, { get: () => async () => value }) as T;

function wiredApp(found: unknown) {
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

/** A value the parameter's schema takes, unique to the parameter, so two ids never coincide. */
function sample(name: string, schema: Record<string, unknown> = {}): string {
  if (Array.isArray(schema["enum"])) return String(schema["enum"][0]);
  if (schema["default"] !== undefined) return String(schema["default"]);
  if (schema["type"] === "integer" || schema["type"] === "number") return "1";
  if (schema["format"] === "date-time") return name === "to" ? "2026-01-02T00:00:00Z" : "2026-01-01T00:00:00Z";
  return `${name}-sample`;
}

const reads: RequestRead[] = [];
let stop: () => void;
beforeAll(() => {
  stop = recordRequestReads(reads);
});
afterAll(() => stop());

describe("the served document declares what each route reads (#120)", () => {
  it("lists every query parameter a handler reads and a requestBody for every body it reads", async () => {
    const document = (await (await wiredApp(null).request("/openapi.json")).json()) as Record<string, unknown>;
    const paths = document["paths"] as Record<string, Record<string, Operation>>;

    let driven = 0;
    for (const found of [null, { id: "x", name: "x" }]) {
      const app = wiredApp(found);
      const routes = new Set(app.routes.filter((r) => r.method !== "ALL").map((r) => `${r.method} ${r.path}`));
      for (const key of routes) {
        const [method, route] = key.split(" ") as [string, string];
        const operation = paths[documentPath(route)]?.[method.toLowerCase()];
        if (operation === undefined) continue;
        const path = route.replace(/:([A-Za-z0-9_]+)/g, (_, name: string) => `${name}-1`);
        const query = new URLSearchParams(
          (operation.parameters ?? [])
            .filter((p) => p.in === "query")
            .map((p) => [p.name, sample(p.name, p.schema)]),
        ).toString();
        for (const url of [path, query === "" ? path : `${path}?${query}`]) {
          const init: RequestInit = { method, headers: { "content-type": "application/json" } };
          if (method !== "GET" && method !== "DELETE") init.body = "{}";
          await app.request(url, init);
          driven++;
        }
      }
    }

    expect(driven).toBeGreaterThan(0);
    expect(undeclaredReads(reads, document)).toEqual([]);
  });
});

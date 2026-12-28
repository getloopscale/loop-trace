import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { createSpanRepository, migrateLatest } from "@looptrace/core/infra";
import type pg from "pg";

import { createApp } from "../app.js";
import { ApiKeyAuthVerifier } from "../auth/api-key-verifier.js";
import { LOOPFACTORY_ROUTES, type ConsumerRoute } from "./loopfactory.contract.js";

// #88: the calls LoopFactory makes most, on a real Postgres with a workspace key as the bearer, the way the
// console's edge forwards them under `/v1`. Each answer must carry every field the contract says LoopFactory
// reads, and the workspace comes from the key, never from the body.

const PG_URI = process.env["LOOPTRACE_PG_URI"];
const suite = PG_URI ? describe : describe.skip;
const BOOTSTRAP = "looptrace_bootstrap_admin_secret";
const WORKSPACE = "ws-loopfactory-contract";

type Json = Record<string, unknown>;

const NANOS_PER_MS = 1_000_000n;
const nanos = (ms: number): string => (BigInt(ms) * NANOS_PER_MS).toString();

function otlpTrace(traceId: string): string {
  const start = Date.now() - 60_000;
  const attributes = {
    "session.id": "factory-task-1",
    "input.value": "fix the flaky test",
    "output.value": "the test waits for the server now",
    "gen_ai.request.model": "claude-opus-4-8",
    "gen_ai.usage.cost": 0.25,
  };
  return JSON.stringify({
    resourceSpans: [
      {
        scopeSpans: [
          {
            spans: [
              {
                traceId,
                spanId: "a1b2c3d4e5f60718",
                name: "builder pass",
                startTimeUnixNano: nanos(start),
                endTimeUnixNano: nanos(start + 1_000),
                attributes: Object.entries(attributes).map(([key, value]) => ({
                  key,
                  value: typeof value === "number" ? { doubleValue: value } : { stringValue: value },
                })),
              },
            ],
          },
        ],
      },
    ],
  });
}

function expectRead(route: ConsumerRoute, answer: Json): void {
  const reads = route.reads!;
  let objects: Json[] = [answer];
  for (const key of reads.at) {
    objects = objects.flatMap((o) => {
      const next = o[key];
      return Array.isArray(next) ? (next as Json[]) : [next as Json];
    });
  }
  expect(objects.length, `${route.method} /v1${route.path} answered nothing at ${reads.at.join(".")}`).toBeGreaterThan(0);
  for (const object of objects) {
    for (const field of reads.fields) {
      expect(object, `${route.method} /v1${route.path} answered no ${field}, and LoopFactory reads it`).toHaveProperty(field);
    }
  }
}

suite("the calls LoopFactory makes, with a workspace key (integration, #88)", () => {
  let pool: pg.Pool;
  let app: ReturnType<typeof createApp>;
  let factoryKey: string;
  let otherKey: string;

  beforeAll(async () => {
    const made = createSpanRepository(PG_URI as string);
    pool = made.pool;
    await migrateLatest(pool);
    app = createApp(made.repo, undefined, {
      pool,
      verifier: new ApiKeyAuthVerifier(pool),
      requireCredential: true,
      bootstrapToken: BOOTSTRAP,
    });
  });

  beforeEach(async () => {
    await pool.query("TRUNCATE spans, traces, sessions, datasets, dataset_items");
    await pool.query("DELETE FROM looptrace_api_keys WHERE id LIKE 'apk-%'");
    factoryKey = await mint(WORKSPACE);
    otherKey = await mint("ws-someone-else");
  });

  afterAll(async () => {
    await pool.end();
  });

  async function mint(workspace: string): Promise<string> {
    const res = await app.request("http://x/v1/admin/keys", {
      method: "POST",
      headers: { "content-type": "application/json", authorization: `Bearer ${BOOTSTRAP}` },
      body: JSON.stringify({
        name: `consumer-${workspace}`,
        scopes: ["observability:read", "observability:write"],
        workspace_id: workspace,
      }),
    });
    expect(res.status).toBe(200);
    return ((await res.json()) as { secret: string }).secret;
  }

  async function call(key: string, method: string, path: string, body?: string | Json): Promise<{ status: number; json: Json }> {
    const res = await app.request(`http://x/v1${path}`, {
      method,
      headers: { "content-type": "application/json", authorization: `Bearer ${key}` },
      ...(body !== undefined ? { body: typeof body === "string" ? body : JSON.stringify(body) } : {}),
    });
    return { status: res.status, json: (await res.json()) as Json };
  }

  it("a trace LoopFactory sends comes back in the list and the detail with every field it reads", async () => {
    const traceId = "0af7651916cd43dd8448eb211c80319c";
    const sent = await call(factoryKey, "POST", LOOPFACTORY_ROUTES.ingest.path, otlpTrace(traceId));
    expect(sent.status).toBe(200);

    const list = await call(factoryKey, "GET", LOOPFACTORY_ROUTES.list.path);
    expect(list.status).toBe(200);
    expect((list.json["traces"] as Json[]).map((t) => t["traceId"])).toEqual([traceId]);
    expectRead(LOOPFACTORY_ROUTES.list, list.json);

    const detail = await call(factoryKey, "GET", `/traces/${traceId}`);
    expect(detail.status).toBe(200);
    expectRead(LOOPFACTORY_ROUTES.detail, detail.json);

    const elsewhere = await call(otherKey, "GET", LOOPFACTORY_ROUTES.list.path);
    expect(elsewhere.json["traces"]).toEqual([]);
  });

  it("a dataset LoopFactory ensures and fills answers every field it reads", async () => {
    const ensured = await call(factoryKey, "POST", LOOPFACTORY_ROUTES.datasetEnsure.path, { name: "factory-evals" });
    expect(ensured.status).toBe(200);
    expectRead(LOOPFACTORY_ROUTES.datasetEnsure, ensured.json);
    const id = ensured.json["id"] as string;

    const added = await call(factoryKey, "POST", `/datasets/${id}/items`, {
      input: "case 1",
      split: "held_out",
      metadata: { case: "case-1" },
    });
    expect(added.status).toBe(200);
    expectRead(LOOPFACTORY_ROUTES.datasetItemAdd, added.json);

    const detail = await call(factoryKey, "GET", `/datasets/${id}`);
    expect(detail.status).toBe(200);
    expectRead(LOOPFACTORY_ROUTES.datasetDetail, detail.json);

    expect((await call(otherKey, "GET", `/datasets/${id}`)).status).toBe(404);
  });
});

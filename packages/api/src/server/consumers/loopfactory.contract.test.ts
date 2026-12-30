import { describe, expect, it } from "vitest";
import type { AuthVerifier, SpanRepository } from "@looptrace/core";

import { createApp } from "../app.js";
import type { CopilotApiDeps } from "../handlers/copilot.js";
import type { EvaluatorApiDeps } from "../handlers/evaluators.js";
import type { ExperimentApiDeps } from "../handlers/experiment.js";
import type { ReplayApiDeps } from "../handlers/replay.js";
import { LOOPFACTORY_ROUTES, type ConsumerRoute } from "./loopfactory.contract.js";

/**
 * #88: LoopFactory's calls against the document `/openapi.json` serves. `createApp` mounts a surface only when it
 * is given its dependencies, and the server's composition root gives all of them, so the app here gets a stub
 * for each: mounting never calls one, and only the route list reaches the document.
 */

type Schema = {
  $ref?: string;
  type?: string;
  properties?: Record<string, Schema>;
  items?: Schema;
  allOf?: Schema[];
  oneOf?: Schema[];
  anyOf?: Schema[];
};

type Operation = {
  responses?: Record<string, { content?: Record<string, { schema?: Schema }> }>;
  requestBody?: { content?: Record<string, { schema?: Schema }> };
};

type OpenApiDocument = {
  paths: Record<string, Record<string, Operation>>;
  components: { schemas: Record<string, Schema> };
};

const stub = <T>(value: unknown): T =>
  new Proxy({}, { get: () => async () => value }) as T;

async function servedDocument(): Promise<OpenApiDocument> {
  const repo = stub<SpanRepository>(null);
  const evaluators = {
    repo: stub(null),
    engine: { evaluatorRepo: stub(null), spanRepo: repo, judge: null, backfillMax: 1 },
  } as unknown as EvaluatorApiDeps;
  const limiter = { tryAcquire: () => true };
  const copilot = { spanRepo: repo, chat: null, limiter } as unknown as CopilotApiDeps;
  const replay = { spanRepo: repo, chat: null, limiter } as unknown as ReplayApiDeps;
  const experiment = {
    spanRepo: repo,
    evaluatorRepo: { listEvaluators: async () => [] },
    chat: null,
    limiter,
  } as unknown as ExperimentApiDeps;
  const verifier: AuthVerifier = { resolvePrincipal: async () => null, verify: async () => false };
  const app = createApp(
    repo,
    undefined,
    { verifier, requireCredential: true },
    evaluators,
    copilot,
    replay,
    experiment,
  );
  const res = await app.request("/openapi.json");
  expect(res.status).toBe(200);
  return (await res.json()) as OpenApiDocument;
}

const document = await servedDocument();

const COMPONENT_PREFIX = "#/components/schemas/";

function resolve(schema: Schema): Schema {
  if (schema.$ref === undefined) return schema;
  const target = document.components.schemas[schema.$ref.slice(COMPONENT_PREFIX.length)];
  if (target === undefined) throw new Error(`the document has no component ${schema.$ref}`);
  return resolve(target);
}

/**
 * The properties a schema has for sure: every branch of an `allOf` adds its own, and of a `oneOf` or `anyOf` only
 * those every branch has count, since LoopFactory cannot know which branch it gets.
 */
function propertiesOf(schema: Schema): Map<string, Schema> {
  const resolved = resolve(schema);
  const found = new Map(Object.entries(resolved.properties ?? {}));
  for (const part of resolved.allOf ?? []) for (const [k, v] of propertiesOf(part)) found.set(k, v);
  const branches = resolved.oneOf ?? resolved.anyOf;
  if (branches !== undefined && branches.length > 0) {
    const [first, ...rest] = branches.map(propertiesOf);
    for (const [k, v] of first!) if (rest.every((b) => b.has(k))) found.set(k, v);
  }
  return found;
}

/** The properties of the object at `at` under a component, stepping into arrays. */
function propertiesAt(component: string, at: readonly string[], route: string): Map<string, Schema> {
  let schema: Schema = { $ref: `${COMPONENT_PREFIX}${component}` };
  const walked: string[] = [];
  for (const key of at) {
    walked.push(key);
    const next = propertiesOf(schema).get(key);
    if (next === undefined) {
      throw new Error(
        `${route}: ${component} has no ${walked.join(".")}, and LoopFactory reads the fields under it`,
      );
    }
    schema = resolve(next);
    if (schema.type === "array" && schema.items !== undefined) schema = schema.items;
  }
  return propertiesOf(schema);
}

const jsonSchema = (content: Record<string, { schema?: Schema }> | undefined): Schema | undefined =>
  content?.["application/json"]?.schema;

const routes = Object.entries(LOOPFACTORY_ROUTES) as [string, ConsumerRoute][];
const label = (r: ConsumerRoute) => `${r.method} /v1${r.path}`;
const operationOf = (r: ConsumerRoute): Operation | undefined =>
  document.paths[`/v1${r.path}`]?.[r.method.toLowerCase()];

describe("the routes LoopFactory calls are in the served OpenAPI document (#88)", () => {
  it.each(routes)("%s is an operation", (_, r) => {
    expect(operationOf(r), `${label(r)} is gone, and LoopFactory calls it`).toBeDefined();
  });

  it.each(routes.filter(([, r]) => r.reads !== undefined))(
    "%s answers every field LoopFactory reads",
    (_, r) => {
      const reads = r.reads!;
      const responses = operationOf(r)?.responses ?? {};
      const ok = reads.status ?? Object.keys(responses).find((status) => /^2\d\d$/.test(status));
      expect(ok, `${label(r)} documents no 2xx answer, and LoopFactory reads it`).toBeDefined();
      expect(responses[ok!], `${label(r)} documents no ${ok} answer, and LoopFactory reads it`).toBeDefined();
      const answered = jsonSchema(responses[ok!]!.content);
      // A route with no named answer is read against the component its handler builds the answer from.
      if (answered?.$ref !== undefined) {
        expect(
          answered.$ref,
          `${label(r)} answers another component, and LoopFactory reads it as ${reads.component}`,
        ).toBe(`${COMPONENT_PREFIX}${reads.component}`);
      }
      const documented = propertiesAt(reads.component, reads.at, label(r));
      const where = [reads.component, ...reads.at].join(".");
      for (const field of reads.fields) {
        if (reads.undocumented?.includes(field)) continue;
        expect(
          documented.has(field),
          `${label(r)}: ${where} has no ${field}, and LoopFactory depends on it`,
        ).toBe(true);
      }
      for (const other of reads.also ?? []) {
        const at = propertiesAt(reads.component, other.at, label(r));
        const path = [reads.component, ...other.at].join(".");
        for (const field of other.fields) {
          expect(at.has(field), `${label(r)}: ${path} has no ${field}, and LoopFactory depends on it`).toBe(true);
        }
      }
    },
  );

  it.each(routes.filter(([, r]) => r.sends !== undefined))(
    "%s takes every field LoopFactory sends",
    (_, r) => {
      const sends = r.sends!;
      const body = jsonSchema(operationOf(r)?.requestBody?.content);
      expect(body, `${label(r)} documents no JSON body, and LoopFactory sends one`).toBeDefined();
      expect(
        body!.$ref,
        `${label(r)} takes another component, and LoopFactory sends ${sends.component}`,
      ).toBe(`${COMPONENT_PREFIX}${sends.component}`);
      const documented = propertiesOf(body!);
      for (const field of sends.fields) {
        expect(
          documented.has(field),
          `${label(r)}: ${sends.component} takes no ${field}, and LoopFactory depends on sending it`,
        ).toBe(true);
      }
    },
  );
});

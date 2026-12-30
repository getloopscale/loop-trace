/**
 * #120 — what a route reads, declared where the route is registered: its body (a JSON schema, a
 * raw payload, or none) and the query parameters it reads. The OpenAPI document is generated from
 * these declarations (`openapi.ts` reads them off `app.routes`), so the document a client is built
 * from cannot list less than the handler reads.
 *
 * The middleware holds the handler to the declaration. Reading a query parameter that is not
 * declared, reading the body of a route declared without one, or answering 2xx to a body the
 * declared schema refuses is a contract violation: it throws an {@link UndeclaredRequestReadError}
 * outside production, so the tests that drive the route fail, and is logged in production, where
 * the request goes on (the document is wrong, the request is not).
 */
import type { Context, MiddlewareHandler } from "hono";
import type { z } from "zod";

import { apiError } from "@looptrace/core";

export type ContractBody =
  /** The route reads no body. With `refuse`, a request that carries one answers 400 INVALID_BODY. */
  | { kind: "none"; refuse?: boolean }
  /** A JSON body, documented as the named component built from `schema`. */
  | { kind: "json"; name: string; schema: z.ZodTypeAny }
  /** A payload the route decodes itself (OTLP), in one of `mediaTypes`. */
  | { kind: "raw"; mediaTypes: string[]; description: string };

export interface RouteContractSpec {
  /** What the body is. Every write route says it, `none` included (the coverage test holds it). */
  body?: ContractBody;
  /** The query parameters the route reads, each with its type, default and description. */
  query?: z.ZodObject<z.ZodRawShape>;
}

const ROUTE_CONTRACT = Symbol("looptrace.routeContract");

type ContractMiddleware = MiddlewareHandler & { [ROUTE_CONTRACT]: RouteContractSpec };

/** A handler read something its contract does not declare, or accepted a body its schema refuses. */
export class UndeclaredRequestReadError extends Error {
  constructor(route: string, what: string) {
    super(`${route} ${what}, which its contract does not declare`);
    this.name = "UndeclaredRequestReadError";
  }
}

/** The contract mounted on a route entry of `app.routes`, if that entry is a contract. */
export function contractOf(handler: unknown): RouteContractSpec | undefined {
  return typeof handler === "function" ? (handler as Partial<ContractMiddleware>)[ROUTE_CONTRACT] : undefined;
}

function violation(c: Context, what: string): void {
  const err = new UndeclaredRequestReadError(`${c.req.method} ${c.req.routePath}`, what);
  if (process.env["NODE_ENV"] !== "production") throw err;
  console.error(JSON.stringify({ level: "error", msg: "route_contract_violation", error: err.message }));
}

const BODY_READERS = ["json", "text", "arrayBuffer", "blob", "formData", "parseBody"] as const;

export function contract(spec: RouteContractSpec): MiddlewareHandler {
  const declared = new Set(Object.keys(spec.query?.shape ?? {}));
  const middleware: MiddlewareHandler = async (c, next) => {
    const body = spec.body;
    if (body?.kind === "none" && body.refuse === true && (await c.req.text()).trim().length > 0) {
      return c.json(apiError("INVALID_BODY", "this route takes no body; its parameters travel in the query"), 400);
    }
    let refusedBySchema = false;
    if (body?.kind === "json") {
      try {
        refusedBySchema = !body.schema.safeParse(await c.req.json()).success;
      } catch {
        // Not JSON: the handler answers it (its own 400), so there is nothing to compare.
      }
    }

    const req = c.req;
    const query = req.query.bind(req);
    const queries = req.queries.bind(req);
    const guard = (key: string | undefined): void => {
      if (key !== undefined && !declared.has(key)) violation(c, `reads the query parameter "${key}"`);
    };
    req.query = ((key?: string) => {
      guard(key);
      return key === undefined ? query() : query(key);
    }) as typeof req.query;
    req.queries = ((key?: string) => {
      guard(key);
      return key === undefined ? queries() : queries(key);
    }) as typeof req.queries;
    if (body === undefined || body.kind === "none") {
      for (const name of BODY_READERS) {
        const read = (req[name] as (...args: unknown[]) => unknown).bind(req);
        (req as unknown as Record<string, unknown>)[name] = (...args: unknown[]) => {
          violation(c, "reads the request body");
          return read(...args);
        };
      }
    }

    await next();
    if (refusedBySchema && c.res.status < 400) violation(c, "accepted a body its schema refuses");
    return undefined;
  };
  return Object.assign(middleware, { [ROUTE_CONTRACT]: spec });
}

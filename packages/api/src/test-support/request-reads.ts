/**
 * Records what route handlers read of a request: each query parameter they ask for, and whether they read a
 * body. The recorder wraps the methods of Hono's request object, so it sees the reads the handlers make while
 * the tests drive them, and names each read by the route pattern of the handler that made it.
 *
 * `undeclaredReads` compares the reads with an OpenAPI document: a query parameter the operation does not
 * list, or a body read by an operation with no `requestBody`, is a read the document does not declare (#120).
 */
import type { Context } from "hono";
import { HonoRequest } from "hono/request";
import { routePath } from "hono/route";

/** One read a handler made. `key` is the query parameter, `*` for the whole query, or the body reader. */
export interface RequestRead {
  readonly method: string;
  readonly route: string;
  readonly kind: "query" | "body";
  readonly key: string;
}

/** The request methods that read a body. `text()` is left out: a route reads it to refuse a body. */
const BODY_READERS = ["json", "arrayBuffer", "blob", "formData", "parseBody"] as const;

type Reader = (this: HonoRequest, ...args: unknown[]) => unknown;

/**
 * Starts recording into `sink`. Returns the function that stops it. Recorders nest: each one installed sees
 * every read until it is stopped.
 */
export function recordRequestReads(sink: RequestRead[]): () => void {
  const proto = HonoRequest.prototype as unknown as Record<string, Reader>;
  const originals = new Map<string, Reader>();
  const routeOf = (req: HonoRequest): string => routePath({ req } as unknown as Context);

  const originalQuery = proto["query"]!;
  originals.set("query", originalQuery);
  proto["query"] = function (this: HonoRequest, ...args: unknown[]) {
    const key = typeof args[0] === "string" ? args[0] : "*";
    sink.push({ method: this.method, route: routeOf(this), kind: "query", key });
    return originalQuery.apply(this, args);
  };
  const originalQueries = proto["queries"]!;
  originals.set("queries", originalQueries);
  proto["queries"] = function (this: HonoRequest, ...args: unknown[]) {
    const key = typeof args[0] === "string" ? args[0] : "*";
    sink.push({ method: this.method, route: routeOf(this), kind: "query", key });
    return originalQueries.apply(this, args);
  };
  for (const name of BODY_READERS) {
    const original = proto[name]!;
    originals.set(name, original);
    proto[name] = function (this: HonoRequest, ...args: unknown[]) {
      sink.push({ method: this.method, route: routeOf(this), kind: "body", key: name });
      return original.apply(this, args);
    };
  }
  return () => {
    for (const [name, original] of originals) proto[name] = original;
  };
}

interface Operation {
  parameters?: { name: string; in: string }[];
  requestBody?: unknown;
}

/** `/v1/spans/:spanId` as the document writes it: `/v1/spans/{spanId}`. */
export function documentPath(route: string): string {
  return route.replace(/:([A-Za-z0-9_]+)/g, "{$1}");
}

/**
 * The reads `document` does not declare, one line each. A read on a route the document leaves out (the admin
 * surface, the probes under their old names) is not checked: there is no operation to declare it.
 */
export function undeclaredReads(reads: readonly RequestRead[], document: Record<string, unknown>): string[] {
  const paths = document["paths"] as Record<string, Record<string, Operation>>;
  const found = new Set<string>();
  for (const read of reads) {
    const operation = paths[documentPath(read.route)]?.[read.method.toLowerCase()];
    if (operation === undefined) continue;
    const label = `${read.method} ${documentPath(read.route)}`;
    if (read.kind === "body") {
      if (operation.requestBody === undefined) found.add(`${label} reads a body (${read.key}) and documents no requestBody`);
      continue;
    }
    const query = (operation.parameters ?? []).filter((p) => p.in === "query").map((p) => p.name);
    if (read.key === "*") {
      if (query.length === 0) found.add(`${label} reads its whole query and documents no query parameter`);
    } else if (!query.includes(read.key)) {
      found.add(`${label} reads the query parameter ${read.key} and does not document it`);
    }
  }
  return [...found].sort();
}

/**
 * Records what route handlers answer: the status, the content type and the body of the response each request
 * ends with, named by the route pattern of the handler that answered. The recorder wraps the `res` setter of
 * Hono's context, which every composed request goes through when a handler returns its response.
 *
 * `undocumentedResponses` compares the 2xx answers with an OpenAPI document and the Zod schemas of its
 * components: a status the operation does not list, a media type its answer does not list, or a JSON body its
 * component's schema refuses is an answer the document does not describe (#125).
 */
import { Hono, type Context } from "hono";
import { routePath } from "hono/route";
import type { z } from "zod";

import { documentPath } from "./request-reads.js";

/** One answer a handler sent. `body` is the text of the response, read from a clone. */
export interface RecordedResponse {
  readonly method: string;
  readonly route: string;
  readonly status: number;
  readonly contentType: string | null;
  readonly body: Promise<string>;
}

/** The prototype of Hono's `Context`, which the package does not export: taken from a context it builds. */
async function contextPrototype(): Promise<object> {
  let proto: object | undefined;
  const probe = new Hono();
  probe.use("*", async (c, next) => {
    proto = Object.getPrototypeOf(c) as object;
    await next();
  });
  probe.get("/", (c) => c.body(null, 204));
  await probe.request("/");
  if (proto === undefined) throw new Error("could not reach Hono's Context to record responses");
  return proto;
}

/**
 * Starts recording into `sink`. Returns the function that stops it. Only the last response a request set is
 * kept, since a middleware may replace the handler's answer on its way out.
 */
export async function recordResponses(sink: RecordedResponse[]): Promise<() => void> {
  const proto = await contextPrototype();
  const original = Object.getOwnPropertyDescriptor(proto, "res");
  if (original?.get === undefined || original.set === undefined) {
    throw new Error("Hono's Context has no res accessor to record responses through");
  }
  const { get, set } = original;
  const slot = new WeakMap<object, number>();
  Object.defineProperty(proto, "res", {
    ...original,
    set(this: Context, res: Response) {
      set.call(this, res);
      const final = get.call(this) as Response;
      const entry: RecordedResponse = {
        method: this.req.method,
        route: routePath(this),
        status: final.status,
        contentType: final.headers.get("content-type"),
        body: final.clone().text(),
      };
      const at = slot.get(this);
      if (at !== undefined && sink[at] !== undefined) sink[at] = entry;
      else slot.set(this, sink.push(entry) - 1);
    },
  });
  return () => Object.defineProperty(proto, "res", original);
}

interface MediaType {
  schema?: { $ref?: string };
}
interface Operation {
  responses?: Record<string, { content?: Record<string, MediaType> }>;
}

const REF = "#/components/schemas/";

/**
 * The 2xx answers `document` does not describe, one line each. An answer on a route the document leaves out (the
 * admin surface, the probes under their old names) is not checked: there is no operation to describe it.
 */
export async function undocumentedResponses(
  responses: readonly RecordedResponse[],
  document: Record<string, unknown>,
  components: Readonly<Record<string, z.ZodTypeAny>>,
): Promise<string[]> {
  const paths = document["paths"] as Record<string, Record<string, Operation>>;
  const found = new Set<string>();
  for (const response of responses) {
    if (response.status < 200 || response.status > 299) continue;
    const operation = paths[documentPath(response.route)]?.[response.method.toLowerCase()];
    if (operation === undefined) continue;
    const label = `${response.method} ${documentPath(response.route)}`;
    const documented = operation.responses?.[String(response.status)];
    if (documented === undefined) {
      const listed = Object.keys(operation.responses ?? {}).filter((s) => s.startsWith("2"));
      found.add(`${label} answers ${response.status} and documents ${listed.join(", ") || "no 2xx"}`);
      continue;
    }
    // A documented answer with no content is a 204, and a 204 cannot carry a body.
    if (documented.content === undefined) continue;
    const mediaType = (response.contentType ?? "").split(";")[0]!.trim();
    const media = documented.content[mediaType];
    if (media === undefined) {
      found.add(`${label} answers ${mediaType || "no content type"} and documents ${Object.keys(documented.content).join(", ")}`);
      continue;
    }
    if (mediaType !== "application/json") continue;
    const ref = media.schema?.$ref;
    const schema = ref?.startsWith(REF) ? components[ref.slice(REF.length)] : undefined;
    if (schema === undefined) {
      found.add(`${label} answers JSON and documents no component schema for it`);
      continue;
    }
    const parsed = schema.safeParse(JSON.parse(await response.body));
    if (!parsed.success) {
      const issue = parsed.error.issues[0]!;
      found.add(`${label} answers a body ${ref!.slice(REF.length)} refuses: ${issue.path.join(".") || "(root)"} ${issue.message}`);
    }
  }
  return [...found].sort();
}

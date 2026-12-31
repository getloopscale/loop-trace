/**
 * Runs with every test file (`setupFiles` in the vitest configs): records what route handlers answer while the
 * tests drive them, and fails the file when a 2xx answer is not what `/openapi.json` declares for its route: a
 * status it does not list, or a body its component's schema refuses (#125).
 */
import { afterAll } from "vitest";

import { recordResponses, undocumentedResponses, type RecordedResponse } from "./response-writes.js";

const responses: RecordedResponse[] = [];
await recordResponses(responses);

afterAll(async () => {
  if (!responses.some((r) => r.status >= 200 && r.status <= 299)) return;
  // Imported here, after the test file's own module mocks are in place (see request-shape-guard.setup.ts).
  const { buildOpenApiDocument, componentSchemas, declaresAnswer } = await import("../server/openapi.js");
  // Only the app's own routes: a test that builds a Hono app of its own answers what it likes.
  const checked = responses.filter((r) => declaresAnswer(`${r.method} ${r.route}`));
  if (checked.length === 0) return;
  const routes = [...new Map(checked.map((r) => [`${r.method} ${r.route}`, { method: r.method, path: r.route }])).values()];
  let document: Record<string, unknown>;
  let components: ReturnType<typeof componentSchemas>;
  try {
    document = buildOpenApiDocument(routes, "response-shape-guard");
    components = componentSchemas();
  } catch (err) {
    if (err instanceof Error && /export is defined on the "@looptrace\/core[^"]*" mock/.test(err.message)) return;
    throw err;
  }
  const found = await undocumentedResponses(checked, document, components);
  if (found.length > 0) {
    throw new Error(`a handler answered what /openapi.json does not declare (#125):\n${found.join("\n")}`);
  }
});

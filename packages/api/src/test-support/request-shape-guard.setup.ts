/**
 * Runs with every test file (`setupFiles` in the vitest configs): records what route handlers read while the
 * tests drive them, and fails the file when a handler read a query parameter or a body that `/openapi.json`
 * does not declare for its route (#120). The tests reach the reads a single probe cannot, the ones a handler
 * makes only after a store found a row or a query was accepted.
 */
import { afterAll } from "vitest";

import { recordRequestReads, undeclaredReads, type RequestRead } from "./request-reads.js";

const reads: RequestRead[] = [];
recordRequestReads(reads);

afterAll(async () => {
  if (reads.length === 0) return;
  // Imported here, after the test file's own module mocks are in place, so it builds with the modules the
  // file chose. A file that replaces `@looptrace/core` with a stub cannot build the document at all: its
  // reads are left to the files that run the real one.
  const { buildOpenApiDocument } = await import("../server/openapi.js");
  const routes = [...new Map(reads.map((r) => [`${r.method} ${r.route}`, { method: r.method, path: r.route }])).values()];
  let document: Record<string, unknown>;
  try {
    document = buildOpenApiDocument(routes, "request-shape-guard");
  } catch (err) {
    if (err instanceof Error && /export is defined on the "@looptrace\/core[^"]*" mock/.test(err.message)) return;
    throw err;
  }
  const found = undeclaredReads(reads, document);
  if (found.length > 0) {
    throw new Error(`a handler read what /openapi.json does not declare (#120):\n${found.join("\n")}`);
  }
});

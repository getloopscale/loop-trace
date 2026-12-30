/**
 * M33 (D5) — M26d dataset routes, extracted out of `app.ts` to keep it under the
 * 500-LoC budget (the M36 review's F5). Behaviour-preserving move: per-verb scope +
 * workspace-from-Principal (M22) are unchanged. The repo port is injected by `createApp`.
 */
import type { Hono } from "hono";
import { z } from "zod";

import {
  type DatasetRepository,
  datasetsResponseSchema,
  datasetSchema,
  datasetDetailSchema,
  datasetItemFieldsSchema,
  normalizeDatasetName,
  NameConflictError,
  apiError,
  zodFieldErrors,
  datasetItemCreateBodySchema,
} from "@looptrace/core";

import { getPrincipal, requireScopeOnPrincipal } from "../auth/middleware.js";
import { contract } from "../route-contract.js";
import {
  datasetItemsAdded,
  datasetsCreated,
  datasetsRenamed,
  datasetsDeleted,
  datasetItemsRemoved,
} from "../metrics.js";
import { bodyLimit413, DATASET_ITEM_MAX_BYTES, DATASET_NAME_MAX_BYTES } from "../body-caps.js"; // M118 (D1)

/** The body of a dataset create or rename: its name, 1 to 120 characters after trimming. */
const datasetNameBodySchema = z.object({ name: z.string() });

// M130 (ISP) — narrowed from the composite `SpanRepository` to the single role used: datasets.
export function registerDatasetRoutes(app: Hono, repo: DatasetRepository): void {
  app.get("/v1/datasets", requireScopeOnPrincipal("observability:read"), contract({}), async (c) => {
    // M26d: all datasets with their item counts, newest-first.
    const datasets = await repo.listDatasets(getPrincipal(c).workspaceId);
    return c.json(datasetsResponseSchema.parse({ datasets }), 200);
  });

  app.post("/v1/datasets", bodyLimit413(DATASET_NAME_MAX_BYTES), requireScopeOnPrincipal("observability:write"), contract({ body: { kind: "json", name: "DatasetNameBody", schema: datasetNameBodySchema } }), async (c) => {
    // M26d: create-or-get a dataset by name (D1, idempotent). 400 on a blank name.
    let body: unknown;
    try {
      body = await c.req.json();
    } catch {
      return c.json(apiError("INVALID_BODY", "invalid json body"), 400);
    }
    const name = normalizeDatasetName((body as { name?: unknown })?.name);
    if (name === null) {
      return c.json(apiError("INVALID_BODY", "dataset name is required (1-120 chars after trim)"), 400);
    }
    const dataset = await repo.createDataset(name, getPrincipal(c).workspaceId);
    datasetsCreated.add(1); // observable: dataset curation volume (pillar c)
    return c.json(datasetSchema.parse(dataset), 200);
  });

  app.get("/v1/datasets/:datasetId", requireScopeOnPrincipal("observability:read"), contract({}), async (c) => {
    // M26d: a dataset + its items (snapshot input/output), or 404 if absent.
    const detail = await repo.getDataset(
      c.req.param("datasetId"),
      getPrincipal(c).workspaceId,
    );
    return detail
      ? c.json(datasetDetailSchema.parse(detail), 200)
      : c.json(apiError("NOT_FOUND", "not found"), 404);
  });

  app.post("/v1/datasets/:datasetId/items", bodyLimit413(DATASET_ITEM_MAX_BYTES), requireScopeOnPrincipal("observability:write"), contract({ body: { kind: "json", name: "DatasetItemCreateBody", schema: datasetItemCreateBodySchema } }), async (c) => {
    // M26d: add a trace to a dataset (snapshot at add-time, D2). 400 on a missing
    // traceId, 404 when the dataset OR the trace is absent (D3); idempotent otherwise.
    let body: unknown;
    try {
      body = await c.req.json();
    } catch {
      return c.json(apiError("INVALID_BODY", "invalid json body"), 400);
    }
    const datasetId = c.req.param("datasetId");
    const ws = getPrincipal(c).workspaceId;
    if (typeof body !== "object" || body === null || Array.isArray(body)) {
      return c.json(apiError("INVALID_BODY", "body must be a JSON object"), 400);
    }
    const b = body as { traceId?: unknown; input?: unknown; output?: unknown; split?: unknown; expected?: unknown; metadata?: unknown };
    // #72: the split (default `fixed`), the expected answer and the metadata of the item.
    const fieldsResult = datasetItemFieldsSchema.safeParse({ split: b.split, expected: b.expected, metadata: b.metadata });
    if (!fieldsResult.success) {
      return c.json(apiError("INVALID_BODY", "invalid item fields", zodFieldErrors(fieldsResult.error)), 400);
    }
    const fields = fieldsResult.data;
    let ok: boolean;
    if (typeof b.traceId === "string" && b.traceId.length > 0) {
      // M26d: add an existing trace by reference (snapshot at add-time).
      ok = await repo.addDatasetItem(datasetId, b.traceId, ws, fields);
    } else if (typeof b.input === "string") {
      // M55: a synthetic item from a playground replay — input/output supplied directly, no source
      // trace. `output` optional (a failed/empty replay may still be a curated negative example).
      const output = typeof b.output === "string" ? b.output : "";
      const MAX = 256 * 1024;
      if (b.input.length > MAX || output.length > MAX) {
        return c.json(apiError("INVALID_BODY", "input/output too large"), 400);
      }
      ok = await repo.addSyntheticDatasetItem(datasetId, b.input, output, ws, fields);
    } else {
      return c.json(apiError("INVALID_BODY", "traceId or input is required"), 400);
    }
    if (!ok) return c.json(apiError("NOT_FOUND", "not found"), 404);
    datasetItemsAdded.add(1);
    const detail = await repo.getDataset(datasetId, ws);
    // detail is non-null here (the dataset existed for the add to succeed).
    return c.json(datasetDetailSchema.parse(detail), 200);
  });

  app.put("/v1/datasets/:datasetId", bodyLimit413(DATASET_NAME_MAX_BYTES), requireScopeOnPrincipal("observability:write"), contract({ body: { kind: "json", name: "DatasetNameBody", schema: datasetNameBodySchema } }), async (c) => {
    // M82: rename a dataset. 400 on a blank name, 404 absent, 409 on a duplicate name (ADR-1).
    let body: unknown;
    try {
      body = await c.req.json();
    } catch {
      return c.json(apiError("INVALID_BODY", "invalid json body"), 400);
    }
    const name = normalizeDatasetName((body as { name?: unknown })?.name);
    if (name === null) {
      return c.json(apiError("INVALID_BODY", "dataset name is required (1-120 chars after trim)"), 400);
    }
    try {
      const updated = await repo.renameDataset(c.req.param("datasetId"), name, getPrincipal(c).workspaceId);
      if (!updated) return c.json(apiError("NOT_FOUND", "not found"), 404);
      datasetsRenamed.add(1); // observable: dataset-rename volume (pillar c)
      return c.json(datasetSchema.parse(updated), 200);
    } catch (err) {
      if (err instanceof NameConflictError) return c.json(apiError("NAME_CONFLICT", err.message), 409);
      throw err;
    }
  });

  app.delete("/v1/datasets/:datasetId", requireScopeOnPrincipal("observability:delete"), contract({ body: { kind: "none" } }), async (c) => {
    // M82: delete a dataset + cascade its items and experiment runs (ADR-2). Idempotent: absent → 404.
    const ok = await repo.deleteDataset(c.req.param("datasetId"), getPrincipal(c).workspaceId);
    if (!ok) return c.json(apiError("NOT_FOUND", "not found"), 404);
    datasetsDeleted.add(1); // observable: dataset-delete volume (pillar c)
    return c.body(null, 204);
  });

  app.delete("/v1/datasets/:datasetId/items/:traceId", requireScopeOnPrincipal("observability:delete"), contract({ body: { kind: "none" } }), async (c) => {
    // M26d: remove an item by (dataset, trace). Idempotent. Returns the dataset (404
    // only if the dataset itself is absent — a missing item is a no-op).
    const datasetId = c.req.param("datasetId");
    const ws = getPrincipal(c).workspaceId;
    await repo.removeDatasetItem(datasetId, c.req.param("traceId"), ws);
    const detail = await repo.getDataset(datasetId, ws);
    if (!detail) return c.json(apiError("NOT_FOUND", "not found"), 404);
    datasetItemsRemoved.add(1); // observable: dataset-item-remove volume (pillar c)
    return c.json(datasetDetailSchema.parse(detail), 200);
  });
}

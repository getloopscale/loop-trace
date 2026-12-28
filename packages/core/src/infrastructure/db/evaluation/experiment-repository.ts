/**
 * M97 (audit B-M1) — the ExperimentRepository role, extracted from the god-adapter into its own file.
 * Pure functions over the shared Drizzle `db` handle (the facade `DrizzleSpanRepository` delegates
 * here), so the 2130-LoC adapter no longer carries the experiment surface. Behavior-preserving: the
 * SQL + shaping are moved verbatim; the existing experiment integration/contract tests are the proof.
 */
import { and, asc, desc, eq, inArray, sql } from "drizzle-orm";
import type { NodePgDatabase } from "drizzle-orm/node-postgres";

import { aggregateRun, finishedStatus } from "../../../domain/evaluation/experiment.js";
import type {
  ExperimentRun,
  ExperimentRunItem,
  ExternalRunWrite,
  RunHeldOut,
  RunMode,
  RunStatus,
  RunVariant,
} from "../../../domain/evaluation/experiment.js";
import { DEFAULT_WORKSPACE_ID } from "../../../domain/principal.js";
import { datasetItems, experimentRunItems, experimentRuns } from "../schema.js";
import { isUuid } from "../uuid.js";

function experimentRunRow(r: typeof experimentRuns.$inferSelect, items?: ExperimentRunItem[]): ExperimentRun {
  return {
    id: r.id,
    datasetId: r.datasetId,
    name: r.name,
    mode: r.mode as RunMode,
    variant: r.variant as RunVariant,
    ...(r.datasetVersion != null ? { datasetVersion: r.datasetVersion } : {}),
    ...(r.heldOutSeed != null && r.heldOutCount != null
      ? {
          heldOut: {
            seed: r.heldOutSeed,
            count: r.heldOutCount,
            itemTraceIds: (r.heldOutItemTraceIds as string[] | null) ?? [],
          },
        }
      : {}),
    status: r.status as RunStatus,
    truncated: r.truncated,
    itemCount: r.itemCount,
    passCount: r.passCount,
    avgScore: r.avgScore ?? undefined,
    totalCostUsd: r.totalCostUsd,
    createdBy: r.createdBy,
    createdAt: r.createdAt.toISOString(),
    ...(r.finishedAt != null ? { finishedAt: r.finishedAt.toISOString() } : {}),
    ...(items ? { items } : {}),
  };
}

function experimentItemRow(r: typeof experimentRunItems.$inferSelect): ExperimentRunItem {
  return {
    datasetItemTraceId: r.datasetItemTraceId,
    inputSnapshot: r.inputSnapshot ?? undefined,
    output: r.output ?? undefined,
    promptTokens: r.promptTokens,
    completionTokens: r.completionTokens,
    totalTokens: r.totalTokens,
    costUsd: r.costUsd ?? undefined,
    latencyMs: r.latencyMs,
    model: r.model,
    scores: (r.scores as ExperimentRunItem["scores"]) ?? [],
    error: r.error ?? undefined,
    ...(r.passed != null ? { passed: r.passed } : {}),
    ...(r.score != null ? { score: r.score } : {}),
  };
}

function itemValues(workspaceId: string, runId: string, it: ExperimentRunItem) {
  return {
    workspaceId,
    runId,
    datasetItemTraceId: it.datasetItemTraceId,
    inputSnapshot: it.inputSnapshot ?? null,
    output: it.output ?? null,
    promptTokens: it.promptTokens,
    completionTokens: it.completionTokens,
    totalTokens: it.totalTokens,
    costUsd: it.costUsd ?? null,
    latencyMs: it.latencyMs,
    model: it.model,
    scores: it.scores,
    error: it.error ?? null,
    passed: it.passed ?? null,
    score: it.score ?? null,
  };
}

export async function createExperimentRun(
  db: NodePgDatabase,
  run: {
    datasetId: string;
    name: string;
    mode?: RunMode;
    variant: RunVariant;
    datasetVersion?: number;
    heldOut?: RunHeldOut;
    status: RunStatus;
    truncated: boolean;
    createdBy: string;
    items: ExperimentRunItem[];
  },
  workspaceId: string = DEFAULT_WORKSPACE_ID,
): Promise<ExperimentRun> {
  // Compute aggregates from the engine's items (single source of truth) + persist run + items atomically.
  const agg = aggregateRun(run.items);
  const runId = await db.transaction(async (tx) => {
    const inserted = await tx
      .insert(experimentRuns)
      .values({
        workspaceId,
        datasetId: run.datasetId,
        name: run.name,
        mode: run.mode ?? "provider",
        variant: run.variant,
        datasetVersion: run.datasetVersion ?? null,
        heldOutSeed: run.heldOut?.seed ?? null,
        heldOutCount: run.heldOut?.count ?? null,
        heldOutItemTraceIds: run.heldOut?.itemTraceIds ?? null,
        status: run.status,
        truncated: run.truncated,
        itemCount: agg.itemCount,
        passCount: agg.passCount,
        avgScore: agg.avgScore ?? null,
        totalCostUsd: agg.totalCostUsd,
        createdBy: run.createdBy,
        // A run that is not `running` is finished as it is written (a provider run is synchronous).
        finishedAt: run.status === "running" ? null : new Date(),
      })
      .returning({ id: experimentRuns.id });
    const id = inserted[0]!.id;
    if (run.items.length > 0) {
      await tx.insert(experimentRunItems).values(run.items.map((it) => itemValues(workspaceId, id, it)));
    }
    return id;
  });
  return (await getExperimentRun(db, runId, workspaceId))!;
}

export async function listExperimentRuns(
  db: NodePgDatabase,
  datasetId: string | undefined,
  workspaceId: string = DEFAULT_WORKSPACE_ID,
): Promise<ExperimentRun[]> {
  const where =
    datasetId !== undefined
      ? and(eq(experimentRuns.workspaceId, workspaceId), eq(experimentRuns.datasetId, datasetId))
      : eq(experimentRuns.workspaceId, workspaceId);
  const rows = await db.select().from(experimentRuns).where(where).orderBy(desc(experimentRuns.createdAt));
  return rows.map((r) => experimentRunRow(r));
}

export async function getExperimentRun(
  db: NodePgDatabase,
  runId: string,
  workspaceId: string = DEFAULT_WORKSPACE_ID,
): Promise<ExperimentRun | null> {
  if (!isUuid(runId)) return null; // non-uuid path param → absent, not a 500
  const runs = await db
    .select()
    .from(experimentRuns)
    .where(and(eq(experimentRuns.id, runId), eq(experimentRuns.workspaceId, workspaceId)))
    .limit(1);
  if (!runs[0]) return null;
  const items = await db
    .select()
    .from(experimentRunItems)
    .where(and(eq(experimentRunItems.runId, runId), eq(experimentRunItems.workspaceId, workspaceId)))
    .orderBy(asc(experimentRunItems.createdAt));
  return experimentRunRow(runs[0], items.map((it) => experimentItemRow(it)));
}

type Tx = Parameters<Parameters<NodePgDatabase["transaction"]>[0]>[0];

/** Lock an external run that still takes results, or say why it does not. */
async function lockRunningExternal(
  tx: Tx,
  runId: string,
  workspaceId: string,
): Promise<{ run: typeof experimentRuns.$inferSelect } | { outcome: "not_found" | "not_external" | "finished" }> {
  if (!isUuid(runId)) return { outcome: "not_found" };
  const rows = await tx
    .select()
    .from(experimentRuns)
    .where(and(eq(experimentRuns.id, runId), eq(experimentRuns.workspaceId, workspaceId)))
    .for("update")
    .limit(1);
  const run = rows[0];
  if (!run) return { outcome: "not_found" };
  if (run.mode !== "external") return { outcome: "not_external" };
  if (run.status !== "running") return { outcome: "finished" };
  return { run };
}

async function runItems(tx: Tx, runId: string, workspaceId: string): Promise<ExperimentRunItem[]> {
  const rows = await tx
    .select()
    .from(experimentRunItems)
    .where(and(eq(experimentRunItems.runId, runId), eq(experimentRunItems.workspaceId, workspaceId)))
    .orderBy(asc(experimentRunItems.createdAt));
  return rows.map((r) => experimentItemRow(r));
}

/**
 * Store results of an external run, idempotent per (run, item): posting an item again replaces its
 * result, so a retried batch leaves the run as one delivery would. Every item must be an item of the
 * run's dataset (and of its held-out draw, when it drew one), or nothing is stored. The run row is
 * locked for the whole write, so concurrent batches and a finish never interleave, and the aggregates
 * are recomputed from every stored row by `aggregateRun`.
 */
export async function recordExternalRunItems(
  db: NodePgDatabase,
  runId: string,
  items: ExperimentRunItem[],
  workspaceId: string = DEFAULT_WORKSPACE_ID,
): Promise<ExternalRunWrite> {
  return db.transaction(async (tx) => {
    const locked = await lockRunningExternal(tx, runId, workspaceId);
    if (!("run" in locked)) return locked;
    const { run } = locked;
    const ids = [...new Set(items.map((i) => i.datasetItemTraceId))];
    const known = await tx
      .select({ traceId: datasetItems.traceId })
      .from(datasetItems)
      .where(
        and(
          eq(datasetItems.datasetId, run.datasetId),
          eq(datasetItems.workspaceId, workspaceId),
          inArray(datasetItems.traceId, ids),
        ),
      );
    const knownIds = new Set(known.map((k) => k.traceId));
    const drawn = run.heldOutItemTraceIds != null ? new Set(run.heldOutItemTraceIds as string[]) : null;
    const unknown = ids.filter((id) => !knownIds.has(id) || (drawn !== null && !drawn.has(id))).sort();
    if (unknown.length > 0) return { outcome: "unknown_items", itemTraceIds: unknown };

    const excluded = (column: string) => sql.raw(`excluded.${column}`);
    await tx
      .insert(experimentRunItems)
      .values(items.map((it) => itemValues(workspaceId, run.id, it)))
      .onConflictDoUpdate({
        target: [experimentRunItems.workspaceId, experimentRunItems.runId, experimentRunItems.datasetItemTraceId],
        set: {
          output: excluded("output"),
          promptTokens: excluded("prompt_tokens"),
          completionTokens: excluded("completion_tokens"),
          totalTokens: excluded("total_tokens"),
          costUsd: excluded("cost_usd"),
          latencyMs: excluded("latency_ms"),
          model: excluded("model"),
          scores: excluded("scores"),
          error: excluded("error"),
          passed: excluded("passed"),
          score: excluded("score"),
        },
      });
    const agg = aggregateRun(await runItems(tx, run.id, workspaceId));
    const updated = await tx
      .update(experimentRuns)
      .set({
        itemCount: agg.itemCount,
        passCount: agg.passCount,
        avgScore: agg.avgScore ?? null,
        totalCostUsd: agg.totalCostUsd,
      })
      .where(and(eq(experimentRuns.id, run.id), eq(experimentRuns.workspaceId, workspaceId)))
      .returning();
    return { outcome: "ok", run: experimentRunRow(updated[0]!) };
  });
}

/**
 * Finish an external run: it takes no more results, and its status says whether any item errored.
 * Finishing a run that is already finished changes nothing and answers `finished`.
 */
export async function finishExternalRun(
  db: NodePgDatabase,
  runId: string,
  workspaceId: string = DEFAULT_WORKSPACE_ID,
): Promise<ExternalRunWrite> {
  return db.transaction(async (tx) => {
    const locked = await lockRunningExternal(tx, runId, workspaceId);
    if (!("run" in locked)) return locked;
    const items = await runItems(tx, locked.run.id, workspaceId);
    const agg = aggregateRun(items);
    const updated = await tx
      .update(experimentRuns)
      .set({
        status: finishedStatus(items),
        itemCount: agg.itemCount,
        passCount: agg.passCount,
        avgScore: agg.avgScore ?? null,
        totalCostUsd: agg.totalCostUsd,
        finishedAt: new Date(),
      })
      .where(and(eq(experimentRuns.id, locked.run.id), eq(experimentRuns.workspaceId, workspaceId)))
      .returning();
    return { outcome: "ok", run: experimentRunRow(updated[0]!) };
  });
}

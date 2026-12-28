/**
 * Synthetic evaluation cases generated from production traces (#78).
 *
 * A job takes a dataset, a source (the traces a trace-list filter matches over a period) and a count.
 * Each seed trace gives what a correct run can be checked against: its root input, the tools its
 * `execute_tool` spans called, in the order they were first called, and the outcome its root reached.
 * A model then varies the input (a persona, constraints, a goal of several steps) and the job stores one
 * dataset item per variation, with the seed's tools and outcome as `expected`, `metadata.source =
 * "synthetic"` and the seed's trace id.
 *
 * What the job refuses rather than guesses:
 *  - the `fixed` split, which holds curated cases ({@link FixedSplitRefusedError});
 *  - no model configured, no trace matching the source, a seed with no input, an answer that is not a
 *    variation: the job or the item fails with the reason, and nothing is made up in its place.
 *
 * Every text the job stores, and every seed text it sends to the model, goes through
 * {@link redactSecrets}, since a stored trace may hold a token.
 *
 * Jobs live in an in-memory, workspace-scoped registry, the same way evaluator-run jobs do
 * (`evaluator-run-job.ts`): state is lost on restart and not shared between replicas.
 */
import { randomUUID } from "node:crypto";

import { z } from "zod";

import type { ChatClient, ChatMessage } from "../provider/chat.js";
import type { DatasetRepository, TraceReadRepository, TraceTreeNode } from "../observability/span-repository.js";
import { listTracesOptionsSchema, type ListTracesOptions } from "../observability/trace-list.js";
import { DEFAULT_DATASET_SPLIT, datasetItemFieldsSchema } from "./dataset.js";
import { mapPool } from "./evaluator-engine.js";
import { deriveKind } from "./evaluator.js";
import { redactSecrets } from "./secret-redaction.js";

/** `metadata.source` of every generated item. */
export const SYNTHETIC_SOURCE = "synthetic";
/** The most items one job may write. */
export const SYNTHETIC_CASES_MAX = 100;
/** How many model calls a job has in flight at once. */
const GENERATION_CONCURRENCY = 4;
/** The seed input sent to the model, and the seed output kept as `expected`, are cut to this many bytes. */
const SEED_TEXT_MAX_BYTES = 8 * 1024;

/** A generated item may not go to the split that holds curated cases. */
export class FixedSplitRefusedError extends Error {
  readonly code = "SPLIT_NOT_ALLOWED";
  constructor(readonly split: string) {
    super(`generated items never go to the ${DEFAULT_DATASET_SPLIT} split, which holds curated cases; name another split`);
    this.name = "FixedSplitRefusedError";
  }
}

/** Throws {@link FixedSplitRefusedError} for the `fixed` split. */
export function assertGeneratedSplit(split: string): void {
  if (split === DEFAULT_DATASET_SPLIT) throw new FixedSplitRefusedError(split);
}

/** Which traces seed the job: the trace-list filters of `GET /v1/traces`, over a required period. */
export const syntheticSourceSchema = listTracesOptionsSchema
  .pick({ status: true, model: true, tag: true, q: true, spanQuery: true, sessionId: true })
  .extend({
    from: z.string().datetime({ offset: true }).describe("Start of the period, ISO 8601."),
    to: z.string().datetime({ offset: true }).describe("End of the period, ISO 8601."),
  })
  .strict();

/** The body of `POST /v1/datasets/:datasetId/synthetic-jobs`. */
export const syntheticCasesRequestSchema = z
  .object({
    split: datasetItemFieldsSchema.shape.split
      .unwrap()
      .describe(`The split the items go to. \`${DEFAULT_DATASET_SPLIT}\` is refused with SPLIT_NOT_ALLOWED.`),
    count: z.number().int().min(1).max(SYNTHETIC_CASES_MAX).describe("How many items to write, spread over the seed traces."),
    source: syntheticSourceSchema,
  })
  .strict();

export type SyntheticCasesRequest = z.infer<typeof syntheticCasesRequestSchema>;

/** What a seed trace gives a generated case. */
export interface SyntheticSeed {
  traceId: string;
  /** The root span's input, unredacted; empty when the root has none. */
  input: string;
  /** The tools the trace called, each named once, in the order first called. */
  tools: string[];
  /** The outcome the root reached: its status and its output. */
  outcome: { status: string; output: string };
}

function flatten(node: TraceTreeNode, out: TraceTreeNode[] = []): TraceTreeNode[] {
  out.push(node);
  for (const child of node.children) flatten(child, out);
  return out;
}

function toolNameOf(span: TraceTreeNode): string | undefined {
  const attr = span.attributes?.["gen_ai.tool.name"];
  return span.toolName ?? (typeof attr === "string" ? attr : undefined);
}

/** Cut to `max` bytes of UTF-8 without splitting a character. */
function boundBytes(text: string, max = SEED_TEXT_MAX_BYTES): string {
  const buf = Buffer.from(text, "utf8");
  if (buf.byteLength <= max) return text;
  return buf.subarray(0, max).toString("utf8").replace(/\uFFFD$/, "");
}

/** The seed a trace tree gives: its root input and outcome, and the tools its spans called. */
export function seedOf(tree: TraceTreeNode): SyntheticSeed {
  const spans = flatten(tree).sort((a, b) => {
    const x = BigInt(a.startTimeUnixNano);
    const y = BigInt(b.startTimeUnixNano);
    return x < y ? -1 : x > y ? 1 : 0;
  });
  const tools: string[] = [];
  for (const span of spans) {
    if (deriveKind(span) !== "tool") continue;
    const name = toolNameOf(span);
    if (name !== undefined && !tools.includes(name)) tools.push(name);
  }
  return {
    traceId: tree.traceId,
    input: tree.inputValue ?? "",
    tools,
    outcome: { status: tree.statusCode ?? "UNSET", output: tree.outputValue ?? "" },
  };
}

/** What the model answers for one variation. */
export const syntheticVariationSchema = z
  .object({
    persona: z.string().min(1).max(500),
    constraints: z.array(z.string().min(1).max(500)).max(10),
    goal: z.string().min(1).max(2000),
    input: z.string().min(1).max(SEED_TEXT_MAX_BYTES),
  })
  .strict();

export type SyntheticVariation = z.infer<typeof syntheticVariationSchema>;

/** A typed refusal of one model answer. */
export class SyntheticVariationError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "SyntheticVariationError";
  }
}

/** Parse the model's answer. Throws {@link SyntheticVariationError} for anything but a variation. */
export function parseVariation(raw: string): SyntheticVariation {
  let value: unknown;
  try {
    value = JSON.parse(raw);
  } catch {
    throw new SyntheticVariationError("model answer is not JSON");
  }
  const parsed = syntheticVariationSchema.safeParse(value);
  if (!parsed.success) {
    const fields = parsed.error.issues.map((i) => i.path.join(".") || "(root)").join(", ");
    throw new SyntheticVariationError(`model answer is not a variation (${fields})`);
  }
  return parsed.data;
}

const SYSTEM_PROMPT = [
  "You write test cases for an AI agent from one of its real runs.",
  "You get the run's input, the tools a correct run calls and the outcome it reached, and a variation number.",
  "Write a new user input that a correct run would answer with the same tools and the same outcome,",
  "from a different persona, with constraints that persona would add, and a goal that takes several steps.",
  "Different variation numbers must give different personas.",
  "Never copy names, addresses, tokens, keys or other personal or secret values from the run; invent none either.",
  'Answer with JSON only: {"persona": string, "constraints": string[], "goal": string, "input": string}.',
].join(" ");

/** The messages that ask for one variation of a seed. The seed's text is redacted before it is sent. */
export function variationMessages(seed: SyntheticSeed, variation: number): ChatMessage[] {
  const payload = {
    seed: {
      input: redactSecrets(boundBytes(seed.input)),
      tools: seed.tools,
      outcome: { status: seed.outcome.status, output: redactSecrets(boundBytes(seed.outcome.output)) },
    },
    variation,
  };
  return [
    { role: "system", content: SYSTEM_PROMPT },
    { role: "user", content: JSON.stringify(payload) },
  ];
}

export type SyntheticJobStatus = "queued" | "running" | "completed" | "failed";

export interface SyntheticCaseJob {
  id: string;
  workspaceId: string;
  datasetId: string;
  split: string;
  status: SyntheticJobStatus;
  /** The count asked for. */
  requested: number;
  /** Seed traces the source matched (at most `requested`). */
  seeds: number;
  written: number;
  errors: number;
  errorDetails: { seedTraceId: string; reason: string }[];
  /** Why the job failed, when it did. */
  errorMessage?: string;
  createdAt: string;
  updatedAt: string;
}

/** A job as the API returns it: everything but the workspace, which the caller's key already names. */
export const syntheticCaseJobResponseSchema = z
  .object({
    id: z.string(),
    datasetId: z.string(),
    split: z.string(),
    status: z.enum(["queued", "running", "completed", "failed"]),
    requested: z.number().int().positive(),
    seeds: z.number().int().nonnegative(),
    written: z.number().int().nonnegative(),
    errors: z.number().int().nonnegative(),
    errorDetails: z.array(z.object({ seedTraceId: z.string(), reason: z.string() }).strict()),
    errorMessage: z.string().optional(),
    createdAt: z.string(),
    updatedAt: z.string(),
  })
  .strict();

export type SyntheticCaseJobView = z.infer<typeof syntheticCaseJobResponseSchema>;

export function toSyntheticCaseJobView(job: SyntheticCaseJob): SyntheticCaseJobView {
  const { workspaceId: _ws, ...view } = job;
  return syntheticCaseJobResponseSchema.parse(view);
}

export interface SyntheticCaseJobRegistryOptions {
  now?: () => string;
  newId?: () => string;
  /** Jobs kept before the oldest is dropped. */
  maxJobs?: number;
}

/** In-memory, workspace-scoped jobs: a job of another workspace reads as absent. */
export class SyntheticCaseJobRegistry {
  private readonly jobs = new Map<string, SyntheticCaseJob>();
  private readonly now: () => string;
  private readonly newId: () => string;
  private readonly maxJobs: number;

  constructor(opts: SyntheticCaseJobRegistryOptions = {}) {
    this.now = opts.now ?? (() => new Date().toISOString());
    this.newId = opts.newId ?? (() => randomUUID());
    this.maxJobs = opts.maxJobs ?? 500;
  }

  create(workspaceId: string, datasetId: string, split: string, requested: number): SyntheticCaseJob {
    const ts = this.now();
    const job: SyntheticCaseJob = {
      id: this.newId(),
      workspaceId,
      datasetId,
      split,
      status: "queued",
      requested,
      seeds: 0,
      written: 0,
      errors: 0,
      errorDetails: [],
      createdAt: ts,
      updatedAt: ts,
    };
    this.jobs.set(job.id, job);
    while (this.jobs.size > this.maxJobs) {
      const oldest = this.jobs.keys().next().value;
      if (oldest === undefined) break;
      this.jobs.delete(oldest);
    }
    return job;
  }

  get(workspaceId: string, id: string): SyntheticCaseJob | null {
    const job = this.jobs.get(id);
    return job && job.workspaceId === workspaceId ? job : null;
  }

  update(id: string, patch: Partial<Omit<SyntheticCaseJob, "id" | "workspaceId" | "createdAt">>): void {
    const job = this.jobs.get(id);
    if (!job) return;
    Object.assign(job, patch, { updatedAt: this.now() });
  }
}

/** What a job reads and writes. */
export interface SyntheticCaseDeps {
  traces: Pick<TraceReadRepository, "listTraces" | "getTraceTree">;
  datasets: Pick<DatasetRepository, "addSyntheticDatasetItem">;
  /** The model that writes the variations; null when the server has none configured. */
  model: ChatClient | null;
}

export const NO_MODEL_REASON =
  "no model is configured for synthetic cases: set LOOPTRACE_JUDGE_BASE_URL and LOOPTRACE_JUDGE_MODEL";

function reasonOf(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

/** The stored fields of one generated item, every text in them redacted. */
function itemFields(seed: SyntheticSeed, variation: SyntheticVariation, split: string, jobId: string) {
  return {
    split,
    expected: {
      tools: seed.tools,
      outcome: { status: seed.outcome.status, output: redactSecrets(boundBytes(seed.outcome.output)) },
    },
    metadata: {
      source: SYNTHETIC_SOURCE,
      seedTraceId: seed.traceId,
      jobId,
      persona: redactSecrets(variation.persona),
      constraints: variation.constraints.map(redactSecrets),
      goal: redactSecrets(variation.goal),
    },
  };
}

/**
 * Run a registered job to its end. Never throws: a failure is recorded on the job as `failed` with the
 * reason, and a failure of one item is recorded in `errorDetails` while the others go on.
 */
export async function runSyntheticCaseJob(
  registry: SyntheticCaseJobRegistry,
  jobId: string,
  datasetId: string,
  request: SyntheticCasesRequest,
  workspaceId: string,
  deps: SyntheticCaseDeps,
): Promise<void> {
  registry.update(jobId, { status: "running" });
  try {
    assertGeneratedSplit(request.split);
    const model = deps.model;
    if (model === null) throw new Error(NO_MODEL_REASON);

    const filter: ListTracesOptions = { ...request.source, orderBy: "recent", dir: "desc", limit: request.count };
    const listed = await deps.traces.listTraces(filter, workspaceId);
    const seeds: SyntheticSeed[] = [];
    for (const t of listed.traces) {
      const tree = await deps.traces.getTraceTree(t.traceId, workspaceId);
      if (tree !== null) seeds.push(seedOf(tree));
    }
    if (seeds.length === 0) throw new Error("no trace matched the source over its period");
    registry.update(jobId, { seeds: seeds.length });

    // Item i is variation floor(i / seeds) of seed i mod seeds, so the count is spread evenly.
    const slots = Array.from({ length: request.count }, (_, i) => ({
      seed: seeds[i % seeds.length]!,
      variation: Math.floor(i / seeds.length) + 1,
    }));
    let written = 0;
    const errorDetails: SyntheticCaseJob["errorDetails"] = [];
    await mapPool(slots, GENERATION_CONCURRENCY, async ({ seed, variation }) => {
      try {
        if (seed.input.trim() === "") throw new SyntheticVariationError("seed trace has no input to vary");
        const answer = parseVariation(await model.ask(variationMessages(seed, variation)));
        const ok = await deps.datasets.addSyntheticDatasetItem(
          datasetId,
          redactSecrets(answer.input),
          "",
          workspaceId,
          itemFields(seed, answer, request.split, jobId),
          "synthetic",
        );
        if (!ok) throw new Error("the dataset no longer exists");
        written += 1;
      } catch (err) {
        errorDetails.push({ seedTraceId: seed.traceId, reason: reasonOf(err) });
      }
      registry.update(jobId, { written, errors: errorDetails.length, errorDetails: [...errorDetails] });
    });

    if (written === 0) {
      registry.update(jobId, {
        status: "failed",
        errorMessage: `no item was written: ${errorDetails[0]?.reason ?? "unknown reason"}`,
      });
      return;
    }
    registry.update(jobId, { status: "completed" });
  } catch (err) {
    registry.update(jobId, { status: "failed", errorMessage: reasonOf(err) });
  }
}

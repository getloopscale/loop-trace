/**
 * A `decisions` evaluator asks OpenAI's Decisions API (`POST /v1/decisions`) one choice question
 * about a span and stores the chosen value as the label and the summed probability of the pass choices
 * as the score. The API answers with calibrated probabilities instead of free text, so the verdict
 * carries no reasons of the model's own: its explanation only restates the probabilities.
 *
 * The key is never stored. The evaluator names the server env var that holds it
 * (`LOOPTRACE_JUDGE_KEY_<NAME>`, the same rule as an `llm_judge` endpoint), and it is read before
 * every call, sent only as a bearer token, and kept out of every error message. The server decides
 * where the API is (`LOOPTRACE_DECISIONS_BASE_URL`); with it unset no decisions evaluator runs.
 */
import { z } from "zod";

import type { DecisionsConfig, DecisionsInputField } from "./decisions-config.js";
import type { MetricOutcome } from "./metric-catalog.js";
import { metricInputs } from "./metric-inputs.js";
import { promptHash } from "./prompt-hash.js";
import { ABSTAIN_LABEL, type Verdict } from "./verdict.js";
import type { TraceTreeNode } from "../observability/span-repository.js";

export {
  DECISIONS_INPUT_FIELDS,
  DECISIONS_MODEL,
  decisionsConfigSchema,
  decisionsRecordConfigSchema,
  type DecisionsConfig,
  type DecisionsInputField,
} from "./decisions-config.js";

/** Typed error for any failure to get a decision. The run records it for the span and writes nothing. */
export class DecisionsError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "DecisionsError";
  }
}

/** The name of the one question an evaluator asks, which its answer is found by. */
export const DECISIONS_QUESTION_NAME = "label";

/**
 * US$ per million input tokens (OpenAI's price for the Decisions API on 2026-12-29; output tokens
 * are not charged). Cached input is priced here like any other input token, which the API bills at
 * the model's own cache rates, so the cost is an estimate for a request that hit the prompt cache.
 */
export const DECISIONS_USD_PER_MILLION_INPUT_TOKENS = 0.1;

/** The most of a span's text sent in one request, in UTF-8 bytes. Bounds cost and latency. */
export const MAX_DECISIONS_INPUT_BYTES = 64 * 1024;

const DECISIONS_TIMEOUT_MS = 30_000;
const SAFE_ERROR_CODE = /^[a-z0-9_.-]{1,64}$/i;

export const DECISIONS_BASE_URL_ENV = "LOOPTRACE_DECISIONS_BASE_URL";

function bounded(text: string): string {
  const buf = Buffer.from(text, "utf8");
  if (buf.byteLength <= MAX_DECISIONS_INPUT_BYTES) return text;
  return buf.subarray(0, MAX_DECISIONS_INPUT_BYTES).toString("utf8");
}

function present(text: string | undefined): string | undefined {
  return text !== undefined && text.trim() !== "" ? text : undefined;
}

/**
 * The text a decision is asked about: each field the config names, in its order, under a heading.
 * Empty when the span has none of them, and the engine then skips the span.
 */
export function decisionsInput(node: TraceTreeNode, fields: readonly DecisionsInputField[]): string {
  const sections: string[] = [];
  for (const field of fields) {
    if (field === "input") {
      const value = present(node.inputValue);
      if (value !== undefined) sections.push(`Input:\n${value}`);
    } else if (field === "output") {
      const value = present(node.outputValue);
      if (value !== undefined) sections.push(`Output:\n${value}`);
    } else {
      const read = metricInputs(node, undefined);
      const calls = "inputs" in read ? read.inputs.toolCalls : [];
      if (calls.length > 0) {
        const lines = calls.map((call) => {
          if (call.arguments === undefined) return `- ${call.name}`;
          const args = typeof call.arguments === "string" ? call.arguments : JSON.stringify(call.arguments);
          return `- ${call.name} ${args}`;
        });
        sections.push(`Tool calls:\n${lines.join("\n")}`);
      }
    }
  }
  return bounded(sections.join("\n\n"));
}

/** The body of `POST /v1/decisions`. */
export interface DecisionsRequest {
  model: string;
  input: string;
  questions: {
    name: string;
    type: "choice";
    instructions: string;
    choices: { value: string; description?: string }[];
  }[];
}

export function decisionsRequest(config: DecisionsConfig, input: string): DecisionsRequest {
  return {
    model: config.model,
    input,
    questions: [
      {
        name: DECISIONS_QUESTION_NAME,
        type: "choice",
        instructions: config.instructions,
        choices: config.choices.map((c) => (c.description !== undefined ? { value: c.value, description: c.description } : { value: c.value })),
      },
    ],
  };
}

/**
 * `sha256:<hex>` of the question the model is asked: its instructions and choices. Stored on each
 * verdict and on a calibration, like a judge's prompt hash, so a changed question shows.
 */
export function decisionsPromptHash(config: DecisionsConfig): string {
  return promptHash(JSON.stringify({ instructions: config.instructions, choices: config.choices }));
}

const choiceValue = z.union([z.string(), z.boolean()]).transform(String);
const answerSchema = z.discriminatedUnion("type", [
  z
    .object({
      type: z.literal("choice"),
      name: z.string().nullable().optional(),
      choice: choiceValue,
      probabilities: z.array(z.object({ value: choiceValue, probability: z.number().min(0).max(1) }).passthrough()),
      confidence: z.number().min(0).max(1).optional(),
    })
    .passthrough(),
  z.object({ type: z.literal("refusal"), name: z.string().nullable().optional() }).passthrough(),
  z.object({ type: z.literal("predicate"), name: z.string().nullable().optional() }).passthrough(),
  z.object({ type: z.literal("score"), name: z.string().nullable().optional() }).passthrough(),
]);
const usageSchema = z.object({ input_tokens: z.number().int().nonnegative() }).passthrough();
const responseSchema = z
  .object({ answers: z.array(z.unknown()), usage: z.unknown().optional() })
  .passthrough();

/** The cost of one request: its input tokens at {@link DECISIONS_USD_PER_MILLION_INPUT_TOKENS}. */
export function decisionsCostUsd(usage: { input_tokens: number }): number {
  return (usage.input_tokens * DECISIONS_USD_PER_MILLION_INPUT_TOKENS) / 1_000_000;
}

function fixed(n: number): string {
  return n.toFixed(3);
}

/**
 * The verdict an answer of the API gives. The label is the chosen value, or `abstain` on a refusal
 * or a passing probability inside the abstain band; the score is the passing probability (the sum of
 * the probabilities of the pass choices) and is left out of an abstention. Throws {@link DecisionsError} on an answer it cannot read.
 */
export function decisionsVerdict(config: DecisionsConfig, body: unknown): Verdict {
  const parsed = responseSchema.safeParse(body);
  if (!parsed.success) throw new DecisionsError("decisions response shape invalid");
  const raw = parsed.data.answers.find(
    (a) => typeof a === "object" && a !== null && (a as { name?: unknown }).name === DECISIONS_QUESTION_NAME,
  );
  if (raw === undefined) throw new DecisionsError(`decisions response has no answer named ${DECISIONS_QUESTION_NAME}`);
  const answer = answerSchema.safeParse(raw);
  if (!answer.success) throw new DecisionsError("decisions answer shape invalid");

  const usage = usageSchema.safeParse(parsed.data.usage);
  const cost = usage.success ? { costUsd: decisionsCostUsd(usage.data) } : {};
  const hash = decisionsPromptHash(config);
  const a = answer.data;
  if (a.type === "refusal") {
    return { label: ABSTAIN_LABEL, explanation: "the model refused to answer", ...cost, promptHash: hash };
  }
  if (a.type !== "choice") throw new DecisionsError(`decisions answer is a ${a.type}, not a choice`);

  const values = new Set(config.choices.map((c) => c.value));
  if (!values.has(a.choice)) throw new DecisionsError("decisions answer chose a value that is not one of the choices");
  const passValues = new Set(config.passChoices);
  const given = new Set(a.probabilities.map((p) => p.value));
  const missing = config.passChoices.find((v) => !given.has(v));
  if (missing !== undefined) throw new DecisionsError(`decisions answer gives no probability for the pass choice ${missing}`);
  const passingProbability = a.probabilities.filter((p) => passValues.has(p.value)).reduce((sum, p) => sum + p.probability, 0);

  const ranked = [...a.probabilities].sort((x, y) => y.probability - x.probability);
  const summary =
    `probabilities: ${ranked.map((p) => `${p.value} ${fixed(p.probability)}`).join(", ")}` +
    (a.confidence !== undefined ? `; confidence ${fixed(a.confidence)}` : "");
  const band = config.abstainBand;
  if (band !== undefined && passingProbability >= band.min && passingProbability <= band.max) {
    return {
      label: ABSTAIN_LABEL,
      explanation: `passing probability ${fixed(passingProbability)} is inside the abstain band ${fixed(band.min)} to ${fixed(band.max)}; ${summary}`,
      ...cost,
      promptHash: hash,
    };
  }
  return { label: a.choice, score: passingProbability, explanation: summary, ...cost, promptHash: hash };
}

/**
 * The verdict labels a calibration of a decisions evaluator reads as pass and fail when the request
 * names none: every pass choice passes and every other choice fails.
 */
export function decisionsCalibrationLabels(config: DecisionsConfig): { pass: string[]; fail: string[] } {
  const passing = new Set(config.passChoices);
  return { pass: [...config.passChoices], fail: config.choices.map((c) => c.value).filter((v) => !passing.has(v)) };
}

/** The seam the engine calls (the real client, or a test stub). */
export interface DecisionsClient {
  /** The parsed JSON answer, or THROWS {@link DecisionsError}. */
  decide(request: DecisionsRequest): Promise<unknown>;
}

/** `POST {baseUrl}/decisions` with native `fetch`. One attempt: a failed span is retried by the next run. */
export class OpenAIDecisionsClient implements DecisionsClient {
  constructor(
    private readonly config: { baseUrl: string; apiKey: string },
    private readonly fetchImpl: typeof fetch = fetch,
  ) {}

  async decide(request: DecisionsRequest): Promise<unknown> {
    const url = `${this.config.baseUrl.replace(/\/+$/, "")}/decisions`;
    let resp: Response;
    try {
      resp = await this.fetchImpl(url, {
        method: "POST",
        headers: { "content-type": "application/json", authorization: `Bearer ${this.config.apiKey}` },
        body: JSON.stringify(request),
        signal: AbortSignal.timeout(DECISIONS_TIMEOUT_MS),
      });
    } catch (err) {
      throw new DecisionsError(`decisions request failed: ${err instanceof Error ? err.name : "unknown error"}`);
    }
    if (!resp.ok) {
      // Only the status and a short error code: the provider's message can quote the key it was sent.
      let code: string | undefined;
      try {
        const body = (await resp.json()) as { error?: { code?: unknown; type?: unknown } };
        const candidate = body?.error?.code ?? body?.error?.type;
        if (typeof candidate === "string" && SAFE_ERROR_CODE.test(candidate)) code = candidate;
      } catch {
        // A body that is not JSON adds nothing to the status.
      }
      throw new DecisionsError(`decisions endpoint returned ${resp.status}${code !== undefined ? ` (${code})` : ""}`);
    }
    try {
      return (await resp.json()) as unknown;
    } catch {
      throw new DecisionsError("decisions response was not JSON");
    }
  }
}

/** Where the server reaches the Decisions API, or null when decisions evaluators are off. */
export function parseDecisionsServerConfig(env: NodeJS.ProcessEnv = process.env): { baseUrl: string } | null {
  const raw = env[DECISIONS_BASE_URL_ENV]?.trim();
  if (!raw) return null;
  let parsed: URL;
  try {
    parsed = new URL(raw);
  } catch {
    throw new Error(`${DECISIONS_BASE_URL_ENV} holds ${JSON.stringify(raw)}, which is not a URL`);
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    throw new Error(`${DECISIONS_BASE_URL_ENV} holds ${JSON.stringify(raw)}, which is not an http or https URL`);
  }
  return { baseUrl: raw.replace(/\/+$/, "") };
}

/** The suffix of the env var that lists the workspaces allowed to use a key. */
export const DECISIONS_KEY_WORKSPACES_SUFFIX = "_WORKSPACES";
const KEY_WORKSPACES_ENV = /^(LOOPTRACE_JUDGE_KEY_[A-Z0-9_]+)_WORKSPACES$/;
const WORKSPACE_ID = /^[A-Za-z0-9_.:-]{1,128}$/;

/** The error code of a key the caller's workspace may not use, at save and at run. */
export const DECISIONS_KEY_NOT_ALLOWED = "DECISIONS_KEY_NOT_ALLOWED";

/** Each key env var, and the workspaces that may name it in a decisions evaluator. */
export type DecisionsKeyPolicy = ReadonlyMap<string, ReadonlySet<string>>;

/**
 * Which workspaces may use each key, from `LOOPTRACE_JUDGE_KEY_<NAME>_WORKSPACES=<id>[,<id>...]`.
 * Read once at startup. A key with no such variable may be used by no workspace, so one tenant can
 * never spend a key the operator set up for another. An empty list or an entry that is not a
 * workspace id stops startup rather than refusing every run.
 */
export function parseDecisionsKeyPolicy(env: NodeJS.ProcessEnv = process.env): DecisionsKeyPolicy {
  const policy = new Map<string, Set<string>>();
  for (const name of Object.keys(env).sort()) {
    const m = KEY_WORKSPACES_ENV.exec(name);
    if (m === null) continue;
    const ids = (env[name] ?? "").split(",").map((id) => id.trim()).filter((id) => id !== "");
    if (ids.length === 0) throw new Error(`${name} lists no workspace`);
    for (const id of ids) {
      if (!WORKSPACE_ID.test(id)) throw new Error(`${name} holds ${JSON.stringify(id)}, which is not a workspace id`);
    }
    policy.set(m[1]!, new Set(ids));
  }
  return policy;
}

export interface EvaluatorDecisionsOptions {
  baseUrl: string;
  /** Which workspaces may use each key ({@link parseDecisionsKeyPolicy}). */
  keyPolicy: DecisionsKeyPolicy;
  /** Where the named key env vars are read. */
  env?: NodeJS.ProcessEnv;
  fetchImpl?: typeof fetch;
}

/** Builds the Decisions API client of an evaluator from the key env var it names. */
export class EvaluatorDecisions {
  constructor(private readonly opts: EvaluatorDecisionsOptions) {}

  /**
   * Why a workspace may not use a key env var, or null when it may. Decided from the allowlist
   * alone, before the env var is read, so the answer never tells whether the variable is set.
   */
  refusal(apiKeyEnv: string, workspaceId: string): string | null {
    if (this.opts.keyPolicy.get(apiKeyEnv)?.has(workspaceId) === true) return null;
    return `${DECISIONS_KEY_NOT_ALLOWED}: this workspace may not use the key env ${apiKeyEnv}`;
  }

  /**
   * The client for a key env var, for a workspace allowed to use it. Throws {@link DecisionsError}
   * when the workspace may not use it or, for an allowed workspace only, when it is not set.
   */
  clientFor(apiKeyEnv: string, workspaceId: string): DecisionsClient {
    const refused = this.refusal(apiKeyEnv, workspaceId);
    if (refused !== null) throw new DecisionsError(refused);
    const apiKey = (this.opts.env ?? process.env)[apiKeyEnv]?.trim();
    if (!apiKey) throw new DecisionsError(`decisions key env ${apiKeyEnv} is not set`);
    return new OpenAIDecisionsClient({ baseUrl: this.opts.baseUrl, apiKey }, this.opts.fetchImpl);
  }
}

/** Scores one target span with a `decisions` evaluator. Never throws: a failure is an `error` outcome. */
export async function scoreDecision(
  config: DecisionsConfig,
  node: TraceTreeNode,
  decisions: EvaluatorDecisions | undefined,
  workspaceId: string,
): Promise<MetricOutcome> {
  if (decisions === undefined) return { kind: "error", reason: "decisions evaluators are not enabled on this server" };
  const refused = decisions.refusal(config.apiKeyEnv, workspaceId);
  if (refused !== null) return { kind: "error", reason: refused };
  const input = decisionsInput(node, config.inputFields);
  if (input === "") return { kind: "skipped", reason: "the span has none of the fields the evaluator reads" };
  try {
    const client = decisions.clientFor(config.apiKeyEnv, workspaceId);
    const body = await client.decide(decisionsRequest(config, input));
    return { kind: "verdict", verdict: decisionsVerdict(config, body) };
  } catch (err) {
    if (err instanceof DecisionsError) return { kind: "error", reason: err.message };
    throw err;
  }
}


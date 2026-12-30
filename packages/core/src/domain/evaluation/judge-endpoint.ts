/**
 * Which judge an `llm_judge` evaluator calls. An evaluator that names no endpoint calls the server
 * judge (`LOOPTRACE_JUDGE_*`); one that names an endpoint calls it with its own `model` and the key
 * held by the env var it names, so a judge of another model family needs no gateway.
 *
 * The server decides where an endpoint may point. `LOOPTRACE_JUDGE_ENDPOINT_ALLOWLIST` lists the
 * base URLs an evaluator may name, and with it unset no evaluator may name one: a tenant that could
 * point a judge anywhere could make this server send requests, and a key, to a host of its choice.
 * The check runs when the evaluator is saved and again before every call, since the allowlist and
 * the env can change after an evaluator was saved.
 *
 * The server also decides who may use a key. An endpoint's `apiKeyEnv` is usable only by the
 * workspaces listed in `LOOPTRACE_JUDGE_KEY_<NAME>_WORKSPACES` (`judge-key-policy.ts`, the same
 * policy a `decisions` evaluator follows), asked before the env var is read (#104).
 */
import type { JudgeEndpoint } from "./judge-endpoint-schema.js";
import { judgeKeyRefusal, type JudgeKeyPolicy } from "./judge-key-policy.js";
import { JudgeError, OpenAICompatibleJudge, type JudgeClient } from "./llm-judge.js";

export { JUDGE_KEY_ENV_PATTERN, judgeEndpointSchema, type JudgeEndpoint } from "./judge-endpoint-schema.js";

/** The part of an `llm_judge` config that says which judge to call. */
export interface JudgeTarget {
  prompt: string;
  model: string;
  endpoint?: JudgeEndpoint | undefined;
}

export interface JudgeEndpointPolicy {
  /** Base URLs an evaluator may name, without a trailing slash. Empty: none. */
  allowedBaseUrls: string[];
}

export const JUDGE_ENDPOINT_ALLOWLIST_ENV = "LOOPTRACE_JUDGE_ENDPOINT_ALLOWLIST";

/** `https://x/v1/` and `https://x/v1` are the same endpoint. */
export function normalizeBaseUrl(url: string): string {
  return url.trim().replace(/\/+$/, "");
}

/** Reads the allowlist. An entry that is not an http(s) URL fails startup rather than matching nothing. */
export function parseJudgeEndpointPolicy(env: NodeJS.ProcessEnv = process.env): JudgeEndpointPolicy {
  const raw = env[JUDGE_ENDPOINT_ALLOWLIST_ENV] ?? "";
  const allowedBaseUrls: string[] = [];
  for (const entry of raw.split(",")) {
    const url = normalizeBaseUrl(entry);
    if (url === "") continue;
    let parsed: URL;
    try {
      parsed = new URL(url);
    } catch {
      throw new Error(`${JUDGE_ENDPOINT_ALLOWLIST_ENV} holds ${JSON.stringify(entry.trim())}, which is not a URL`);
    }
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
      throw new Error(`${JUDGE_ENDPOINT_ALLOWLIST_ENV} holds ${JSON.stringify(entry.trim())}, which is not an http or https URL`);
    }
    allowedBaseUrls.push(url);
  }
  return { allowedBaseUrls };
}

export interface EvaluatorJudgesOptions {
  /** The server judge's model, reported by calibrations. */
  defaultModel?: string;
  policy: JudgeEndpointPolicy;
  /** Which workspaces may use each key env var an endpoint names (`parseJudgeKeyPolicy`). */
  keyPolicy: JudgeKeyPolicy;
  /** Where the named key env vars are read. */
  env?: NodeJS.ProcessEnv;
  fetchImpl?: typeof fetch;
}

/** Builds and keeps the judge clients of the evaluators that name their own endpoint. */
export class EvaluatorJudges {
  private readonly clients = new Map<string, JudgeClient>();
  private readonly allowed: Set<string>;

  constructor(private readonly opts: EvaluatorJudgesOptions) {
    this.allowed = new Set(opts.policy.allowedBaseUrls.map(normalizeBaseUrl));
  }

  /** Why an endpoint may not be used, or null when it may. Checked when an evaluator is saved. */
  refusal(endpoint: JudgeEndpoint): string | null {
    const url = normalizeBaseUrl(endpoint.baseUrl);
    if (!this.allowed.has(url)) return `judge endpoint ${url} is not in ${JUDGE_ENDPOINT_ALLOWLIST_ENV}`;
    return null;
  }

  /**
   * Why a workspace may not use the key an endpoint names, or null when it may or the endpoint
   * names none. Decided from the key policy alone, so it never tells whether the env var is set.
   */
  keyRefusal(endpoint: JudgeEndpoint, workspaceId: string): string | null {
    if (endpoint.apiKeyEnv === undefined) return null;
    return judgeKeyRefusal(this.opts.keyPolicy, endpoint.apiKeyEnv, workspaceId);
  }

  /**
   * The judge of an endpoint for a workspace. Throws {@link JudgeError} when it may not or cannot
   * be called; the key env var is read only for a workspace allowed to use it.
   */
  judgeFor(target: JudgeTarget & { endpoint: JudgeEndpoint }, workspaceId: string): JudgeClient {
    const endpoint = target.endpoint;
    const refused = this.refusal(endpoint) ?? this.keyRefusal(endpoint, workspaceId);
    if (refused !== null) throw new JudgeError(refused);
    const baseUrl = normalizeBaseUrl(endpoint.baseUrl);
    let apiKey: string | undefined;
    if (endpoint.apiKeyEnv !== undefined) {
      apiKey = (this.opts.env ?? process.env)[endpoint.apiKeyEnv]?.trim();
      if (!apiKey) throw new JudgeError(`judge key env ${endpoint.apiKeyEnv} is not set`);
    }
    // The key is part of the cache key only through its env var name; its value never leaves here.
    const cacheKey = JSON.stringify([baseUrl, target.model, endpoint.apiKeyEnv ?? null, endpoint.temperature ?? null, apiKey ?? null]);
    let client = this.clients.get(cacheKey);
    if (client === undefined) {
      client = new OpenAICompatibleJudge(
        {
          baseUrl,
          model: target.model,
          apiKey,
          ...(endpoint.temperature !== undefined ? { temperature: endpoint.temperature } : {}),
        },
        this.opts.fetchImpl,
      );
      this.clients.set(cacheKey, client);
    }
    return client;
  }

  /** The model the evaluator calls: its own with an endpoint, the server judge's otherwise. */
  modelFor(target: JudgeTarget): string | null {
    if (target.endpoint !== undefined) return target.model;
    return this.opts.defaultModel ?? null;
  }
}

/**
 * The judge for an evaluator of a workspace, or the reason there is none. `judges` absent means the
 * server was built without per-evaluator endpoints (a test app, or an older composition root).
 */
export function resolveJudge(
  defaultJudge: JudgeClient | null,
  judges: EvaluatorJudges | undefined,
  target: JudgeTarget,
  workspaceId: string,
): JudgeClient | string {
  const endpoint = target.endpoint;
  if (endpoint === undefined) return defaultJudge ?? "judge not configured";
  if (judges === undefined) return "per-evaluator judge endpoints are not enabled on this server";
  try {
    return judges.judgeFor({ ...target, endpoint }, workspaceId);
  } catch (err) {
    if (err instanceof JudgeError) return err.message;
    throw err;
  }
}

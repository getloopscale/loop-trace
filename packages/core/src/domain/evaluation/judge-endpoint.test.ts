import { describe, expect, it } from "vitest";

import { evaluatorSchema } from "./evaluator.js";
import { EvaluatorJudges, parseJudgeEndpointPolicy, resolveJudge } from "./judge-endpoint.js";
import type { JudgeClient } from "./llm-judge.js";

/** Records every request and answers a fixed verdict, like an OpenAI compatible server. */
function recordingFetch(verdict: string) {
  const calls: { url: string; authorization: string | null; model: string }[] = [];
  const fetchImpl = (async (url: string, init: RequestInit) => {
    const headers = new Headers(init.headers);
    calls.push({
      url,
      authorization: headers.get("authorization"),
      model: (JSON.parse(String(init.body)) as { model: string }).model,
    });
    return new Response(JSON.stringify({ choices: [{ message: { content: verdict } }] }), { status: 200 });
  }) as unknown as typeof fetch;
  return { calls, fetchImpl };
}

const defaultJudge: JudgeClient = { judge: async () => ({ label: "from-default" }) };

describe("evaluator judge endpoint schema", () => {
  const judgeEv = (endpoint: unknown) => ({
    name: "q",
    kind: "llm_judge",
    config: { prompt: "p", model: "m", endpoint },
  });

  it("accepts a base URL and the name of the env var that holds the key", () => {
    const parsed = evaluatorSchema.safeParse(
      judgeEv({ baseUrl: "https://judge.example/v1", apiKeyEnv: "LOOPTRACE_JUDGE_KEY_ANTHROPIC" }),
    );
    expect(parsed.success).toBe(true);
  });

  it("refuses a key in place of an env var name", () => {
    expect(evaluatorSchema.safeParse(judgeEv({ baseUrl: "https://judge.example/v1", apiKey: "sk-123" })).success).toBe(false);
  });

  it("refuses an env var outside the judge key namespace, so an evaluator cannot send another server secret", () => {
    for (const name of ["LOOPTRACE_PG_URI", "LOOPTRACE_JUDGE_API_KEY", "HOME", "looptrace_judge_key_x"]) {
      expect(evaluatorSchema.safeParse(judgeEv({ baseUrl: "https://judge.example/v1", apiKeyEnv: name })).success).toBe(false);
    }
  });

  it("refuses a base URL that is not http or https", () => {
    expect(evaluatorSchema.safeParse(judgeEv({ baseUrl: "file:///etc/passwd" })).success).toBe(false);
  });

  it("refuses abstain as a pass or fail label, since abstain is its own verdict", () => {
    expect(evaluatorSchema.safeParse({ name: "q", kind: "rule", config: { predicate: "" }, passLabel: "abstain" }).success).toBe(false);
    expect(evaluatorSchema.safeParse({ name: "q", kind: "rule", config: { predicate: "" }, failLabel: "abstain" }).success).toBe(false);
  });
});

describe("parseJudgeEndpointPolicy", () => {
  it("allows no endpoint when the allowlist is unset", () => {
    expect(parseJudgeEndpointPolicy({}).allowedBaseUrls).toEqual([]);
  });

  it("reads a comma separated allowlist and drops trailing slashes", () => {
    expect(
      parseJudgeEndpointPolicy({ LOOPTRACE_JUDGE_ENDPOINT_ALLOWLIST: "https://a.example/v1/, http://127.0.0.1:9000" }).allowedBaseUrls,
    ).toEqual(["https://a.example/v1", "http://127.0.0.1:9000"]);
  });

  it("fails at startup on an entry that is not an http URL", () => {
    expect(() => parseJudgeEndpointPolicy({ LOOPTRACE_JUDGE_ENDPOINT_ALLOWLIST: "judge.example" })).toThrow(
      /LOOPTRACE_JUDGE_ENDPOINT_ALLOWLIST/,
    );
  });
});

describe("EvaluatorJudges", () => {
  const policy = { allowedBaseUrls: ["https://a.example/v1", "https://b.example"] };
  const keyPolicy = new Map([
    ["LOOPTRACE_JUDGE_KEY_A", new Set(["ws"])],
    ["LOOPTRACE_JUDGE_KEY_B", new Set(["ws"])],
  ]);

  it("calls the evaluator's own endpoint with its model and the key from the named env var", async () => {
    const { calls, fetchImpl } = recordingFetch('{"label":"pass"}');
    const judges = new EvaluatorJudges({
      policy,
      keyPolicy,
      env: { LOOPTRACE_JUDGE_KEY_A: "key-a" },
      fetchImpl,
    });
    const client = judges.judgeFor({
      prompt: "p",
      model: "model-a",
      endpoint: { baseUrl: "https://a.example/v1/", apiKeyEnv: "LOOPTRACE_JUDGE_KEY_A" },
    }, "ws");
    expect(await client.judge("p", "io")).toEqual({ label: "pass" });
    expect(calls).toEqual([{ url: "https://a.example/v1/chat/completions", authorization: "Bearer key-a", model: "model-a" }]);
  });


  it("refuses an endpoint outside the allowlist, before any call", () => {
    const { calls, fetchImpl } = recordingFetch('{"label":"pass"}');
    const judges = new EvaluatorJudges({ policy, keyPolicy, env: {}, fetchImpl });
    const config = { prompt: "p", model: "m", endpoint: { baseUrl: "https://attacker.example/v1" } };
    expect(judges.refusal(config.endpoint)).toMatch(/not in LOOPTRACE_JUDGE_ENDPOINT_ALLOWLIST/);
    expect(() => judges.judgeFor(config, "ws")).toThrow(/not in LOOPTRACE_JUDGE_ENDPOINT_ALLOWLIST/);
    expect(calls).toEqual([]);
  });

  it("fails closed when the named env var is not set, instead of calling without a key", () => {
    const judges = new EvaluatorJudges({ policy, keyPolicy, env: {} });
    expect(() =>
      judges.judgeFor({ prompt: "p", model: "m", endpoint: { baseUrl: "https://b.example", apiKeyEnv: "LOOPTRACE_JUDGE_KEY_B" } }, "ws"),
    ).toThrow(/LOOPTRACE_JUDGE_KEY_B is not set/);
  });

  it("names the model each evaluator calls", () => {
    const judges = new EvaluatorJudges({ defaultModel: "server-model", policy, keyPolicy, env: {} });
    expect(judges.modelFor({ prompt: "p", model: "own", endpoint: { baseUrl: "https://b.example" } })).toBe("own");
    expect(judges.modelFor({ prompt: "p", model: "ignored" })).toBe("server-model");
  });
});

describe("which workspaces may use a judge key (#104)", () => {
  const policy = { allowedBaseUrls: ["https://a.example/v1"] };
  const keyPolicy = new Map([["LOOPTRACE_JUDGE_KEY_A", new Set(["ws-a"])]]);
  const target = (apiKeyEnv: string) => ({ prompt: "p", model: "m", endpoint: { baseUrl: "https://a.example/v1", apiKeyEnv } });

  it("calls the endpoint with the key for a workspace the key is listed for", async () => {
    const { calls, fetchImpl } = recordingFetch('{"label":"pass"}');
    const judges = new EvaluatorJudges({ policy, keyPolicy, env: { LOOPTRACE_JUDGE_KEY_A: "key-a" }, fetchImpl });
    expect(await judges.judgeFor(target("LOOPTRACE_JUDGE_KEY_A"), "ws-a").judge("p", "io")).toEqual({ label: "pass" });
    expect(calls.map((c) => c.authorization)).toEqual(["Bearer key-a"]);
  });

  it("refuses another workspace and a key listed for none, before any call", () => {
    const { calls, fetchImpl } = recordingFetch('{"label":"pass"}');
    const judges = new EvaluatorJudges({
      policy,
      keyPolicy,
      env: { LOOPTRACE_JUDGE_KEY_A: "key-a", LOOPTRACE_JUDGE_KEY_UNLISTED: "key-u" },
      fetchImpl,
    });
    expect(() => judges.judgeFor(target("LOOPTRACE_JUDGE_KEY_A"), "ws-b")).toThrow(
      "JUDGE_KEY_NOT_ALLOWED: this workspace may not use the key env LOOPTRACE_JUDGE_KEY_A",
    );
    expect(() => judges.judgeFor(target("LOOPTRACE_JUDGE_KEY_UNLISTED"), "ws-a")).toThrow(
      "JUDGE_KEY_NOT_ALLOWED: this workspace may not use the key env LOOPTRACE_JUDGE_KEY_UNLISTED",
    );
    expect(calls).toEqual([]);
  });

  it("refuses in the same words whether the key env is set or not, and never with the key", () => {
    const set = new EvaluatorJudges({ policy, keyPolicy, env: { LOOPTRACE_JUDGE_KEY_A: "key-a" } });
    const unset = new EvaluatorJudges({ policy, keyPolicy, env: {} });
    const reason = (judges: EvaluatorJudges) => resolveJudge(defaultJudge, judges, target("LOOPTRACE_JUDGE_KEY_A"), "ws-b");
    expect(reason(set)).toBe("JUDGE_KEY_NOT_ALLOWED: this workspace may not use the key env LOOPTRACE_JUDGE_KEY_A");
    expect(reason(unset)).toBe(reason(set));
    expect(String(reason(set))).not.toContain("key-a");
  });

  it("lets any workspace call an allowed endpoint that names no key", async () => {
    const { calls, fetchImpl } = recordingFetch('{"label":"pass"}');
    const judges = new EvaluatorJudges({ policy, keyPolicy, env: {}, fetchImpl });
    const client = judges.judgeFor({ prompt: "p", model: "m", endpoint: { baseUrl: "https://a.example/v1" } }, "ws-b");
    expect(await client.judge("p", "io")).toEqual({ label: "pass" });
    expect(calls.map((c) => c.authorization)).toEqual([null]);
  });
});

describe("resolveJudge", () => {
  it("uses the server judge for an evaluator that names no endpoint", async () => {
    const judges = new EvaluatorJudges({ policy: { allowedBaseUrls: [] }, keyPolicy: new Map(), env: {} });
    const client = resolveJudge(defaultJudge, judges, { prompt: "p", model: "m" }, "ws");
    expect(typeof client).not.toBe("string");
    expect(await (client as JudgeClient).judge("p", "io")).toEqual({ label: "from-default" });
  });

  it("gives the refusal as the reason, so the run records it per span", () => {
    const judges = new EvaluatorJudges({ policy: { allowedBaseUrls: [] }, keyPolicy: new Map(), env: {} });
    expect(resolveJudge(defaultJudge, judges, { prompt: "p", model: "m", endpoint: { baseUrl: "https://a.example" } }, "ws")).toMatch(
      /not in LOOPTRACE_JUDGE_ENDPOINT_ALLOWLIST/,
    );
  });

  it("says why when no judge can serve the evaluator", () => {
    expect(resolveJudge(null, undefined, { prompt: "p", model: "m" }, "ws")).toBe("judge not configured");
    expect(resolveJudge(defaultJudge, undefined, { prompt: "p", model: "m", endpoint: { baseUrl: "https://a.example" } }, "ws")).toBe(
      "per-evaluator judge endpoints are not enabled on this server",
    );
  });
});

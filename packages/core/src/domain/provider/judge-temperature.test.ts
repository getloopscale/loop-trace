import { describe, expect, it } from "vitest";

import { parseJudgeConfig } from "../evaluation/evaluator-config.js";
import { JudgeError, OpenAICompatibleJudge } from "../evaluation/llm-judge.js";
import { OpenAICompatibleChat, OpenAICompatibleReplay } from "./chat.js";

const env = { LOOPTRACE_JUDGE_BASE_URL: "https://llm.test/v1", LOOPTRACE_JUDGE_MODEL: "fixed-temperature-model" };
const verdict = JSON.stringify({ score: 1, label: "pass", explanation: "ok" });

/**
 * A provider whose model only takes the default temperature, as OpenAI's gpt-6-luna does: any
 * `temperature` other than 1 answers 400 `unsupported_value`, the way the real endpoint does.
 */
function fixedTemperatureProvider(reply: string): { fetch: typeof fetch; bodies: Record<string, unknown>[] } {
  const bodies: Record<string, unknown>[] = [];
  const fn = (async (_url: string, init: RequestInit) => {
    const body = JSON.parse(String(init.body)) as Record<string, unknown>;
    bodies.push(body);
    const rejected = "temperature" in body && body["temperature"] !== 1;
    const payload = rejected
      ? { error: { type: "invalid_request_error", param: "temperature", code: "unsupported_value" } }
      : { choices: [{ message: { content: reply } }], usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 } };
    return {
      ok: !rejected,
      status: rejected ? 400 : 200,
      headers: { get: () => null },
      json: async () => payload,
    } as unknown as Response;
  }) as unknown as typeof fetch;
  return { fetch: fn, bodies };
}

function judgeConfig(extra: Record<string, string> = {}) {
  const config = parseJudgeConfig({ ...env, ...extra });
  if (config === null) throw new Error("the test env must configure the judge");
  return config;
}

describe("a judge model that only takes the default temperature", () => {
  it("answers the copilot's question when LOOPTRACE_JUDGE_TEMPERATURE is unset", async () => {
    const provider = fixedTemperatureProvider("pong");
    const copilot = new OpenAICompatibleChat(judgeConfig(), provider.fetch);
    await expect(copilot.ask([{ role: "user", content: "what did the model reply?" }])).resolves.toBe("pong");
    expect(provider.bodies[0]).not.toHaveProperty("temperature");
  });

  it("judges a span when LOOPTRACE_JUDGE_TEMPERATURE is unset", async () => {
    const provider = fixedTemperatureProvider(verdict);
    const judge = new OpenAICompatibleJudge(judgeConfig(), provider.fetch);
    await expect(judge.judge("score this", "pong")).resolves.toMatchObject({ score: 1 });
    expect(provider.bodies[0]).not.toHaveProperty("temperature");
  });

  it("replays an experiment's span when LOOPTRACE_JUDGE_TEMPERATURE is unset", async () => {
    const provider = fixedTemperatureProvider("pong");
    const replay = new OpenAICompatibleReplay(judgeConfig(), provider.fetch);
    await expect(replay.run([{ role: "user", content: "ping" }])).resolves.toMatchObject({ content: "pong" });
    expect(provider.bodies[0]).not.toHaveProperty("temperature");
  });

  it("still reports the provider's refusal when a temperature it rejects is configured", async () => {
    const provider = fixedTemperatureProvider(verdict);
    const judge = new OpenAICompatibleJudge(judgeConfig({ LOOPTRACE_JUDGE_TEMPERATURE: "0" }), provider.fetch);
    await expect(judge.judge("score this", "pong")).rejects.toThrow(new JudgeError("chat endpoint returned 400"));
  });
});

describe("LOOPTRACE_JUDGE_TEMPERATURE", () => {
  it("is sent as the request's temperature when set", async () => {
    const provider = fixedTemperatureProvider("pong");
    await new OpenAICompatibleChat(judgeConfig({ LOOPTRACE_JUDGE_TEMPERATURE: "1" }), provider.fetch).ask([]);
    expect(provider.bodies[0]?.["temperature"]).toBe(1);
  });

  it("keeps 0 as a value, for models that take it", () => {
    expect(judgeConfig({ LOOPTRACE_JUDGE_TEMPERATURE: "0" }).temperature).toBe(0);
  });

  it.each(["warm", "-0.1", "2.5", ""])("refuses %j at startup instead of guessing", (raw) => {
    expect(() => parseJudgeConfig({ ...env, LOOPTRACE_JUDGE_TEMPERATURE: raw })).toThrow(/LOOPTRACE_JUDGE_TEMPERATURE/);
  });
});

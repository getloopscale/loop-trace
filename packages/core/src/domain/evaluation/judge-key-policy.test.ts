import { describe, expect, it } from "vitest";

import { judgeKeyRefusal, parseJudgeKeyPolicy } from "./judge-key-policy.js";

describe("which workspaces may use a judge key", () => {
  it("reads each key's allowlist from LOOPTRACE_JUDGE_KEY_<NAME>_WORKSPACES", () => {
    const policy = parseJudgeKeyPolicy({
      LOOPTRACE_JUDGE_KEY_OPENAI_WORKSPACES: " ws-a , ws-b ",
      LOOPTRACE_JUDGE_KEY_OTHER_WORKSPACES: "ws-c",
      LOOPTRACE_JUDGE_KEY_OPENAI: "not-a-real-key",
    });
    expect([...policy.entries()].map(([k, v]) => [k, [...v]])).toEqual([
      ["LOOPTRACE_JUDGE_KEY_OPENAI", ["ws-a", "ws-b"]],
      ["LOOPTRACE_JUDGE_KEY_OTHER", ["ws-c"]],
    ]);
  });

  it("stops startup on an empty allowlist or an entry that is not a workspace id", () => {
    expect(() => parseJudgeKeyPolicy({ LOOPTRACE_JUDGE_KEY_OPENAI_WORKSPACES: " , " })).toThrow(/LOOPTRACE_JUDGE_KEY_OPENAI_WORKSPACES/);
    expect(() => parseJudgeKeyPolicy({ LOOPTRACE_JUDGE_KEY_OPENAI_WORKSPACES: "ws a" })).toThrow(/LOOPTRACE_JUDGE_KEY_OPENAI_WORKSPACES/);
  });

  it("lets a listed workspace use a key and refuses every other one, and a key with no allowlist, without reading the env", () => {
    const policy = parseJudgeKeyPolicy({ LOOPTRACE_JUDGE_KEY_OPENAI_WORKSPACES: "ws-a" });
    expect(judgeKeyRefusal(policy, "LOOPTRACE_JUDGE_KEY_OPENAI", "ws-a")).toBeNull();
    expect(judgeKeyRefusal(policy, "LOOPTRACE_JUDGE_KEY_OPENAI", "ws-b")).toBe(
      "JUDGE_KEY_NOT_ALLOWED: this workspace may not use the key env LOOPTRACE_JUDGE_KEY_OPENAI",
    );
    expect(judgeKeyRefusal(policy, "LOOPTRACE_JUDGE_KEY_OTHER", "ws-a")).toBe(
      "JUDGE_KEY_NOT_ALLOWED: this workspace may not use the key env LOOPTRACE_JUDGE_KEY_OTHER",
    );
  });
});

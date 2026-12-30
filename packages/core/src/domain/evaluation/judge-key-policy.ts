/**
 * Which workspaces may use each judge key (#104). An evaluator never holds a key: it names the
 * server env var that does (`LOOPTRACE_JUDGE_KEY_<NAME>`), whether it is a `decisions` evaluator or
 * an `llm_judge` or LLM metric with its own endpoint. Every one of them asks this one policy before
 * the env var is read, so a tenant can neither spend a key the operator set up for another tenant
 * nor learn whether such a variable exists.
 */

/** The suffix of the env var that lists the workspaces allowed to use a key. */
export const JUDGE_KEY_WORKSPACES_SUFFIX = "_WORKSPACES";
const KEY_WORKSPACES_ENV = /^(LOOPTRACE_JUDGE_KEY_[A-Z0-9_]+)_WORKSPACES$/;
const WORKSPACE_ID = /^[A-Za-z0-9_.:-]{1,128}$/;

/** The error code of a key the caller's workspace may not use, at save and at run. */
export const JUDGE_KEY_NOT_ALLOWED = "JUDGE_KEY_NOT_ALLOWED";

/** Each key env var, and the workspaces that may name it in an evaluator. */
export type JudgeKeyPolicy = ReadonlyMap<string, ReadonlySet<string>>;

/**
 * Which workspaces may use each key, from `LOOPTRACE_JUDGE_KEY_<NAME>_WORKSPACES=<id>[,<id>...]`.
 * Read once at startup. A key with no such variable may be used by no workspace. An empty list or
 * an entry that is not a workspace id stops startup rather than refusing every run.
 */
export function parseJudgeKeyPolicy(env: NodeJS.ProcessEnv = process.env): JudgeKeyPolicy {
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

/**
 * Why a workspace may not use a key env var, or null when it may. Decided from the policy alone,
 * never from the env, so the answer is the same whether the variable is set or not.
 */
export function judgeKeyRefusal(policy: JudgeKeyPolicy, apiKeyEnv: string, workspaceId: string): string | null {
  if (policy.get(apiKeyEnv)?.has(workspaceId) === true) return null;
  return `${JUDGE_KEY_NOT_ALLOWED}: this workspace may not use the key env ${apiKeyEnv}`;
}

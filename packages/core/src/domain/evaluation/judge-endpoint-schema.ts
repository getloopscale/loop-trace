/**
 * The shape of an evaluator's own judge endpoint. Its own module so `evaluator.ts` can hold it in
 * the evaluator schema without importing the judge client (`judge-endpoint.ts`).
 */
import { z } from "zod";

/**
 * The env vars a judge key may be read from. A fixed prefix keeps an evaluator from naming any
 * other server secret (`LOOPTRACE_PG_URI`, the server judge's own key) and having it sent as a
 * bearer token to its endpoint.
 */
export const JUDGE_KEY_ENV_PATTERN = /^LOOPTRACE_JUDGE_KEY_[A-Z0-9_]{1,64}$/;

/**
 * An evaluator's own OpenAI-compatible endpoint. The key is never stored: `apiKeyEnv` names the
 * server env var that holds it, and only that name is kept and returned.
 */
export const judgeEndpointSchema = z
  .object({
    baseUrl: z
      .string()
      .max(2048)
      .url()
      .refine((u) => /^https?:\/\//i.test(u), { message: "baseUrl must be an http or https URL" }),
    apiKeyEnv: z
      .string()
      .regex(JUDGE_KEY_ENV_PATTERN, "apiKeyEnv must name an env var LOOPTRACE_JUDGE_KEY_<NAME>")
      .optional(),
    /** Sent as the request temperature when set; unset leaves the model's default. */
    temperature: z.number().min(0).max(2).optional(),
  })
  .strict();

export type JudgeEndpoint = z.infer<typeof judgeEndpointSchema>;

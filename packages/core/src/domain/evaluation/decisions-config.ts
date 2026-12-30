/**
 * The config of a `decisions` evaluator: a choice question asked of OpenAI's Decisions API about a
 * span. Its own module so `evaluator.ts` can hold it in the evaluator schema without importing the
 * client (`decisions.ts`).
 */
import { z } from "zod";

import { JUDGE_KEY_ENV_PATTERN } from "./judge-endpoint-schema.js";
import { ABSTAIN_LABEL } from "./verdict.js";

/** The one model the Decisions API serves. */
export const DECISIONS_MODEL = "gpt-6-luna";

/**
 * What of the target span the question is asked about: its `input.value`, its `output.value`, and
 * the tool calls of its subtree (`execute_tool` spans, by `gen_ai.tool.name` and
 * `gen_ai.tool.call.arguments`).
 */
export const DECISIONS_INPUT_FIELDS = ["input", "output", "tool_calls"] as const;
export type DecisionsInputField = (typeof DECISIONS_INPUT_FIELDS)[number];

/** The API takes 2 to 255 choices. */
export const MAX_DECISIONS_CHOICES = 255;

const choiceSchema = z
  .object({
    value: z
      .string()
      .min(1)
      .max(256)
      .refine((v) => v !== ABSTAIN_LABEL, { message: `"${ABSTAIN_LABEL}" is reserved for an answer the evaluator abstains on` }),
    description: z.string().min(1).max(4096).optional(),
  })
  .strict();

/**
 * The passing probabilities the evaluator abstains on, both ends included. A span whose passing
 * probability falls inside gets the `abstain` label and no score.
 */
const abstainBandSchema = z
  .object({ min: z.number().min(0).max(1), max: z.number().min(0).max(1) })
  .strict()
  .refine((b) => b.min <= b.max, { message: "abstainBand.min must not be above abstainBand.max", path: ["min"] });

export const decisionsConfigSchema = z
  .object({
    model: z.string().min(1).default(DECISIONS_MODEL),
    /** What the model is asked to decide. The API refuses a question without instructions. */
    instructions: z.string().trim().min(1).max(32_768),
    choices: z.array(choiceSchema).min(2).max(MAX_DECISIONS_CHOICES),
    /**
     * The choices that pass, at least one. The verdict's score is the sum of their probabilities,
     * and a calibration counts each of them as pass by default.
     */
    passChoices: z.array(z.string().min(1)).min(1),
    inputFields: z.array(z.enum(DECISIONS_INPUT_FIELDS)).min(1).default(["input", "output"]),
    abstainBand: abstainBandSchema.optional(),
    /**
     * The server env var that holds the OpenAI key, `LOOPTRACE_JUDGE_KEY_<NAME>`. The key itself is
     * never stored or returned; only this name is. Only the workspaces listed in
     * `LOOPTRACE_JUDGE_KEY_<NAME>_WORKSPACES` may name it.
     */
    apiKeyEnv: z
      .string()
      .regex(JUDGE_KEY_ENV_PATTERN, "apiKeyEnv must name an env var LOOPTRACE_JUDGE_KEY_<NAME>")
      // `<key env>_WORKSPACES` lists who may use a key; it is never a key itself.
      .refine((name) => !name.endsWith("_WORKSPACES"), { message: "apiKeyEnv must not name a _WORKSPACES allowlist" }),
  })
  .strict()
  .superRefine((c, ctx) => {
    const values = c.choices.map((ch) => ch.value);
    const seen = new Set<string>();
    values.forEach((v, i) => {
      if (seen.has(v)) ctx.addIssue({ code: z.ZodIssueCode.custom, path: ["choices", i, "value"], message: `choice ${v} is listed twice` });
      seen.add(v);
    });
    const passing = new Set<string>();
    c.passChoices.forEach((v, i) => {
      if (!seen.has(v)) {
        ctx.addIssue({ code: z.ZodIssueCode.custom, path: ["passChoices", i], message: `pass choice ${v} is not the value of one of the choices` });
      } else if (passing.has(v)) {
        ctx.addIssue({ code: z.ZodIssueCode.custom, path: ["passChoices", i], message: `pass choice ${v} is listed twice` });
      }
      passing.add(v);
    });
    if (new Set(c.inputFields).size !== c.inputFields.length) {
      ctx.addIssue({ code: z.ZodIssueCode.custom, path: ["inputFields"], message: "inputFields lists a field twice" });
    }
  });

export type DecisionsConfig = z.output<typeof decisionsConfigSchema>;

/** A stored `decisions` config, as the API returns it. */
export const decisionsRecordConfigSchema = z
  .object({
    model: z.string(),
    instructions: z.string(),
    choices: z.array(z.object({ value: z.string(), description: z.string().optional() }).strict()),
    passChoices: z.array(z.string()),
    inputFields: z.array(z.enum(DECISIONS_INPUT_FIELDS)),
    abstainBand: z.object({ min: z.number(), max: z.number() }).strict().optional(),
    apiKeyEnv: z.string(),
  })
  .strict();

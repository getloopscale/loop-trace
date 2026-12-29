/**
 * Calibration of an evaluator against ground truth (#74). `POST` measures the evaluator's verdicts
 * over a period against annotations or a named `eval.<name>.label` and stores the run; `GET` lists
 * the stored runs, newest first. The workspace comes from the Principal, never the body (M22).
 */
import type { Context } from "hono";

import {
  MAX_CALIBRATION_VERDICTS,
  apiError,
  calibrationRecordSchema,
  calibrationRequestSchema,
  calibrationsListResponseSchema,
  computeCalibration,
  decisionsPromptHash,
  metricDefinition,
  pairVerdicts,
  promptHash,
  zodFieldErrors,
  type EvaluatorRecord,
} from "@looptrace/core";

import { getPrincipal } from "../auth/middleware.js";
import type { EvaluatorApiDeps } from "./evaluators.js";

/** The annotator a calibration against annotations reads when the request names none. */
const DEFAULT_ANNOTATOR = "HUMAN";

/** The prompt the evaluator's judge is given: its own, or its LLM metric's (#77). Null when it calls no judge. */
function judgePromptOf(ev: EvaluatorRecord): string | null {
  if (ev.kind === "llm_judge") return ev.config.prompt;
  if (ev.kind === "metric") return metricDefinition(ev.config.metric)?.prompt ?? null;
  return null;
}

/** The prompt hash a calibration records: the judge's prompt, or a decisions evaluator's question. */
function promptHashOf(ev: EvaluatorRecord): string | null {
  if (ev.kind === "decisions") return decisionsPromptHash(ev.config);
  const prompt = judgePromptOf(ev);
  return prompt !== null ? promptHash(prompt) : null;
}

function judgeModelOf(ev: EvaluatorRecord, deps: EvaluatorApiDeps): string | null {
  if (ev.kind === "decisions") return ev.config.model;
  if (ev.kind === "rule" || judgePromptOf(ev) === null) return null;
  const target = { prompt: "", model: ev.config.model ?? "", endpoint: ev.config.endpoint };
  if (deps.engine.judges !== undefined) return deps.engine.judges.modelFor(target);
  return ev.config.endpoint !== undefined ? target.model : null;
}

/**
 * The verdict labels that mean pass and fail when the request names none. A decisions evaluator's
 * labels are its choices: the pass choice passes and every other choice fails.
 */
function defaultJudgeLabels(ev: EvaluatorRecord): { pass: string[]; fail: string[] } {
  if (ev.kind === "decisions") {
    return { pass: [ev.config.passChoice], fail: ev.config.choices.map((c) => c.value).filter((v) => v !== ev.config.passChoice) };
  }
  return { pass: [ev.passLabel ?? "pass"], fail: [ev.failLabel ?? "fail"] };
}

export async function createCalibrationHandler(c: Context, deps: EvaluatorApiDeps): Promise<Response> {
  const ws = getPrincipal(c).workspaceId;
  if (deps.calibrations === undefined) {
    return c.json(apiError("CALIBRATION_UNAVAILABLE", "calibration is not enabled on this server"), 503);
  }
  let body: unknown;
  try {
    body = await c.req.json();
  } catch {
    return c.json(apiError("INVALID_BODY", "invalid json body"), 400);
  }
  const parsed = calibrationRequestSchema.safeParse(body);
  if (!parsed.success) {
    return c.json(apiError("INVALID_CALIBRATION", "invalid calibration", zodFieldErrors(parsed.error)), 400);
  }
  const ev = await deps.repo.getEvaluator(c.req.param("id") ?? "", ws);
  if (ev === null) return c.json(apiError("EVALUATOR_NOT_FOUND", "not found"), 404);

  const req = parsed.data;
  if (req.groundTruth.source === "span_evaluation" && req.groundTruth.name === ev.name) {
    return c.json(
      apiError("INVALID_CALIBRATION", "the ground truth cannot be the evaluator's own verdicts"),
      400,
    );
  }
  const groundTruth =
    req.groundTruth.source === "annotation"
      ? { source: "annotation" as const, name: req.groundTruth.name, annotatorKind: req.groundTruth.annotatorKind ?? DEFAULT_ANNOTATOR }
      : { source: "span_evaluation" as const, name: req.groundTruth.name };
  const judgeLabels = req.judgeLabels ?? defaultJudgeLabels(ev);
  const from = new Date(req.from);
  const to = new Date(req.to);

  const rows = await deps.calibrations.loadCalibrationRows(ws, ev.name, groundTruth, from, to, MAX_CALIBRATION_VERDICTS);
  const { pairs, excluded, pairedBy } = pairVerdicts(
    rows.judgeRows,
    rows.truthRows,
    judgeLabels,
    req.mapping,
    req.truthResolution,
  );
  const figures = computeCalibration(pairs);
  const record = await deps.calibrations.saveCalibration(ws, {
    evaluatorId: ev.id,
    evaluatorName: ev.name,
    from: from.toISOString(),
    to: to.toISOString(),
    groundTruth,
    mapping: req.mapping,
    judgeLabels,
    truthResolution: req.truthResolution,
    judgeModel: judgeModelOf(ev, deps),
    promptHash: promptHashOf(ev),
    ...figures,
    excluded,
    pairedBy,
    truncated: rows.truncated,
  });
  return c.json(calibrationRecordSchema.parse(record), 200);
}

export async function listCalibrationsHandler(c: Context, deps: EvaluatorApiDeps): Promise<Response> {
  const ws = getPrincipal(c).workspaceId;
  if (deps.calibrations === undefined) {
    return c.json(apiError("CALIBRATION_UNAVAILABLE", "calibration is not enabled on this server"), 503);
  }
  const ev = await deps.repo.getEvaluator(c.req.param("id") ?? "", ws);
  if (ev === null) return c.json(apiError("EVALUATOR_NOT_FOUND", "not found"), 404);
  const calibrations = await deps.calibrations.listCalibrations(ws, ev.id);
  return c.json(calibrationsListResponseSchema.parse({ calibrations }), 200);
}

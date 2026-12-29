import { describe, expect, it } from "vitest";

import {
  decodeEvaluationCursor,
  encodeEvaluationCursor,
  evaluationListQuerySchema,
  evaluationsPage,
  type EvaluationPageRow,
} from "./evaluation-list.js";

const ID = "6f1c2a52-4f4e-4a8f-9d43-1d2f0c9a7b10";

function row(n: number): EvaluationPageRow {
  return {
    evaluation: {
      traceId: `t${n}`,
      spanId: `s${n}`,
      label: "fail",
      score: null,
      explanation: null,
      judgeModel: null,
      promptHash: null,
      costUsd: null,
      evaluatedAt: "2026-12-29T00:00:00.000001Z",
    },
    cursor: { evaluatedAtMicros: `179843040000000${n}`, id: ID },
  };
}

describe("evaluation list cursor (#105)", () => {
  it("decodes the cursor it encodes, to the microsecond", () => {
    const cursor = { evaluatedAtMicros: "1798430400000001", id: ID };
    expect(decodeEvaluationCursor(encodeEvaluationCursor(cursor))).toEqual(cursor);
  });

  it("refuses a cursor it did not issue", () => {
    for (const raw of ["not-a-cursor", Buffer.from('{"t":"1.5","id":"x"}').toString("base64url"), ""]) {
      expect(decodeEvaluationCursor(raw)).toBeNull();
    }
  });
});

describe("evaluations page (#105)", () => {
  it("answers a cursor past the last row only when a row past the page was read", () => {
    const more = evaluationsPage([row(1), row(2)], 1);
    expect(more.evaluations.map((e) => e.traceId)).toEqual(["t1"]);
    expect(decodeEvaluationCursor(more.nextCursor!)).toEqual(row(1).cursor);

    expect(evaluationsPage([row(1)], 1).nextCursor).toBeNull();
    expect(evaluationsPage([], 1)).toEqual({ evaluations: [], nextCursor: null });
  });
});

describe("evaluation list query (#105)", () => {
  const period = { from: "2026-12-01T00:00:00Z", to: "2026-12-02T00:00:00Z" };

  it("takes a period, a label, a cursor and a limit from the query string", () => {
    const cursor = encodeEvaluationCursor(row(1).cursor);
    expect(evaluationListQuerySchema.parse({ ...period, label: "fail", cursor, limit: "1" })).toEqual({
      ...period,
      label: "fail",
      cursor,
      limit: 1,
    });
    expect(evaluationListQuerySchema.parse(period).limit).toBe(100);
  });

  it("refuses a missing or reversed period, a limit out of range and an unknown parameter", () => {
    for (const q of [
      { from: period.from },
      { from: period.to, to: period.from },
      { ...period, limit: "0" },
      { ...period, limit: "501" },
      { ...period, labels: "fail" },
    ]) {
      expect(evaluationListQuerySchema.safeParse(q).success).toBe(false);
    }
  });
});

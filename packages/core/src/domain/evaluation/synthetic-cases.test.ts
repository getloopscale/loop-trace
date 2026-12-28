import { describe, expect, it } from "vitest";

import type { ChatClient, ChatMessage } from "../provider/chat.js";
import type { TraceTreeNode } from "../observability/span-repository.js";
import type { ListTracesOptions, TraceListResponse } from "../observability/trace-list.js";
import type { DatasetItemFields } from "./dataset.js";
import { REDACTED } from "./secret-redaction.js";
import {
  FixedSplitRefusedError,
  SYNTHETIC_SOURCE,
  SyntheticCaseJobRegistry,
  assertGeneratedSplit,
  parseVariation,
  runSyntheticCaseJob,
  seedOf,
  syntheticCasesRequestSchema,
  type SyntheticCaseDeps,
  type SyntheticCasesRequest,
} from "./synthetic-cases.js";

const WS = "ws-synthetic";
const DATASET = "00000000-0000-4000-8000-000000000001";

function span(over: Partial<TraceTreeNode> & Pick<TraceTreeNode, "spanId" | "traceId">): TraceTreeNode {
  return {
    name: "step",
    startTimeUnixNano: "1700000000000000000",
    endTimeUnixNano: "1700000000100000000",
    children: [],
    ...over,
  };
}

/** A seed trace: an agent root with the given input and two tool calls under it. */
function agentTrace(traceId: string, input: string): TraceTreeNode {
  return span({
    spanId: `${traceId}-root`,
    traceId,
    name: "invoke_agent travel",
    inputValue: input,
    outputValue: `booked for ${traceId}`,
    statusCode: "OK",
    children: [
      span({
        spanId: `${traceId}-t1`,
        traceId,
        parentSpanId: `${traceId}-root`,
        name: "execute_tool search_flights",
        startTimeUnixNano: "1700000000010000000",
        toolName: "search_flights",
        attributes: { "gen_ai.operation.name": "execute_tool" },
      }),
      span({
        spanId: `${traceId}-t2`,
        traceId,
        parentSpanId: `${traceId}-root`,
        name: "execute_tool book_flight",
        startTimeUnixNano: "1700000000020000000",
        attributes: { "gen_ai.operation.name": "execute_tool", "gen_ai.tool.name": "book_flight" },
      }),
      span({
        spanId: `${traceId}-llm`,
        traceId,
        parentSpanId: `${traceId}-root`,
        name: "chat",
        startTimeUnixNano: "1700000000005000000",
        model: "gpt-x",
      }),
    ],
  });
}

interface Written {
  datasetId: string;
  input: string;
  output: string;
  workspaceId: string | undefined;
  fields: DatasetItemFields | undefined;
  idPrefix: string | undefined;
}

/** The fake model answers each request with a variation built from what it was sent. */
function fakeModel(answer?: (messages: ChatMessage[]) => string): ChatClient & { calls: ChatMessage[][] } {
  const calls: ChatMessage[][] = [];
  return {
    calls,
    ask: async (messages) => {
      calls.push(messages);
      if (answer) return answer(messages);
      const sent = JSON.parse(messages[messages.length - 1]!.content) as { seed: { input: string }; variation: number };
      return JSON.stringify({
        persona: `traveller ${sent.variation}`,
        constraints: ["budget under 300 EUR"],
        goal: "find and book a flight in two steps",
        input: `As traveller ${sent.variation}: ${sent.seed.input}`,
      });
    },
  };
}

function fakeDeps(traces: TraceTreeNode[], model: ChatClient | null): SyntheticCaseDeps & { written: Written[]; listed: ListTracesOptions[] } {
  const written: Written[] = [];
  const listed: ListTracesOptions[] = [];
  return {
    written,
    listed,
    model,
    traces: {
      listTraces: async (opts?: ListTracesOptions, workspaceId?: string): Promise<TraceListResponse> => {
        expect(workspaceId).toBe(WS);
        listed.push(opts ?? {});
        const limit = opts?.limit ?? traces.length;
        const page = traces.slice(0, limit).map((t) => ({ traceId: t.traceId }));
        return { traces: page, total: traces.length, limit, offset: 0 };
      },
      getTraceTree: async (traceId: string, workspaceId?: string) => {
        expect(workspaceId).toBe(WS);
        return traces.find((t) => t.traceId === traceId) ?? null;
      },
    },
    datasets: {
      addSyntheticDatasetItem: async (datasetId, input, output, workspaceId, fields, idPrefix) => {
        written.push({ datasetId, input, output, workspaceId, fields, idPrefix });
        return true;
      },
    },
  };
}

function request(over: Partial<SyntheticCasesRequest> = {}): SyntheticCasesRequest {
  return {
    split: "synthetic",
    count: 10,
    source: { from: "2026-12-01T00:00:00Z", to: "2026-12-28T00:00:00Z", spanQuery: "kind:tool" },
    ...over,
  };
}

async function run(deps: SyntheticCaseDeps, req: SyntheticCasesRequest) {
  const registry = new SyntheticCaseJobRegistry();
  const job = registry.create(WS, DATASET, req.split, req.count);
  await runSyntheticCaseJob(registry, job.id, DATASET, req, WS, deps);
  return registry.get(WS, job.id)!;
}

describe("runSyntheticCaseJob", () => {
  it("writes 10 items over 5 seed traces, each naming its seed and the synthetic source", async () => {
    const seeds = Array.from({ length: 5 }, (_, i) => agentTrace(`seed-${i}`, `fly me to city ${i}`));
    const deps = fakeDeps(seeds, fakeModel());
    const job = await run(deps, request());

    expect(job.status).toBe("completed");
    expect(job.written).toBe(10);
    expect(job.seeds).toBe(5);
    expect(deps.written).toHaveLength(10);
    const seedIds = new Set(seeds.map((s) => s.traceId));
    const perSeed = new Map<string, number>();
    for (const item of deps.written) {
      expect(item.datasetId).toBe(DATASET);
      expect(item.workspaceId).toBe(WS);
      expect(item.idPrefix).toBe("synthetic");
      expect(item.fields?.split).toBe("synthetic");
      const meta = item.fields?.metadata as Record<string, unknown>;
      expect(meta["source"]).toBe(SYNTHETIC_SOURCE);
      const seed = meta["seedTraceId"] as string;
      expect(seedIds.has(seed)).toBe(true);
      perSeed.set(seed, (perSeed.get(seed) ?? 0) + 1);
      expect(meta["jobId"]).toBe(job.id);
      expect(item.input).toContain("As traveller");
      expect(item.fields?.expected).toEqual({
        tools: ["search_flights", "book_flight"],
        outcome: { status: "OK", output: `booked for ${seed}` },
      });
    }
    // Every seed is used, and each twice: the count is spread over the seeds.
    expect([...perSeed.values()]).toEqual([2, 2, 2, 2, 2]);
  });

  it("reads the seeds through the trace filter of the request, newest first and no more than the count", async () => {
    const deps = fakeDeps([agentTrace("only", "go")], fakeModel());
    await run(deps, request({ count: 3, source: { from: "2026-12-01T00:00:00Z", to: "2026-12-02T00:00:00Z", model: "gpt-x", status: "ok" } }));
    expect(deps.listed).toEqual([
      { from: "2026-12-01T00:00:00Z", to: "2026-12-02T00:00:00Z", model: "gpt-x", status: "ok", orderBy: "recent", dir: "desc", limit: 3 },
    ]);
  });

  it("stores redacted text when the seed's input carries a token, and never sends the token to the model", async () => {
    const token = "ghp_aBcDeFgHiJkLmNoPqRsTuVwXyZ0123456789";
    const seed = agentTrace("with-token", `push with ${token} to main`);
    // A model that copies the seed, or makes up a secret of its own, must not get it stored.
    const model = fakeModel(() =>
      JSON.stringify({ persona: "ops", constraints: [`use ${token}`], goal: "push", input: `push with ${token} now` }),
    );
    const deps = fakeDeps([seed], model);
    const job = await run(deps, request({ count: 1 }));

    expect(job.written).toBe(1);
    const item = deps.written[0]!;
    expect(item.input).toBe(`push with ${REDACTED} now`);
    expect(JSON.stringify(item.fields)).not.toContain(token);
    expect(JSON.stringify(model.calls)).not.toContain(token);
  });

  it("refuses the fixed split before reading a trace or calling the model", async () => {
    const model = fakeModel();
    const deps = fakeDeps([agentTrace("s", "go")], model);
    const job = await run(deps, request({ split: "fixed" }));
    expect(job.status).toBe("failed");
    expect(job.errorMessage).toMatch(/fixed/);
    expect(deps.written).toHaveLength(0);
    expect(deps.listed).toHaveLength(0);
    expect(model.calls).toHaveLength(0);
  });

  it("fails with the reason when no model is configured, and writes nothing", async () => {
    const deps = fakeDeps([agentTrace("s", "go")], null);
    const job = await run(deps, request());
    expect(job.status).toBe("failed");
    expect(job.errorMessage).toMatch(/LOOPTRACE_JUDGE_BASE_URL/);
    expect(deps.written).toHaveLength(0);
  });

  it("fails when no trace matches the source", async () => {
    const deps = fakeDeps([], fakeModel());
    const job = await run(deps, request());
    expect(job.status).toBe("failed");
    expect(job.errorMessage).toMatch(/no trace matched/);
  });

  it("writes no item for an answer that is not a variation, and records why", async () => {
    let n = 0;
    const model = fakeModel((messages) => {
      n += 1;
      if (n === 1) return "Sure! Here is a variation.";
      const sent = JSON.parse(messages[1]!.content) as { seed: { input: string } };
      return JSON.stringify({ persona: "p", constraints: [], goal: "g", input: sent.seed.input });
    });
    const deps = fakeDeps([agentTrace("s", "go")], model);
    const job = await run(deps, request({ count: 2 }));
    expect(job.status).toBe("completed");
    expect(job.written).toBe(1);
    expect(job.errors).toBe(1);
    expect(job.errorDetails[0]).toEqual({ seedTraceId: "s", reason: expect.stringMatching(/not JSON/) });
  });

  it("fails the job when every item failed", async () => {
    const deps = fakeDeps([agentTrace("s", "go")], fakeModel(() => "{}"));
    const job = await run(deps, request({ count: 2 }));
    expect(job.status).toBe("failed");
    expect(job.written).toBe(0);
    expect(job.errors).toBe(2);
    expect(job.errorMessage).toMatch(/no item was written/);
  });

  it("records a seed with no input as an error instead of inventing one", async () => {
    const empty = span({ spanId: "r", traceId: "no-input" });
    const model = fakeModel();
    const deps = fakeDeps([empty], model);
    const job = await run(deps, request({ count: 1 }));
    expect(job.status).toBe("failed");
    expect(job.errorDetails[0]?.reason).toMatch(/no input/);
    expect(model.calls).toHaveLength(0);
  });
});

describe("assertGeneratedSplit", () => {
  it("throws a typed error for the fixed split", () => {
    expect(() => assertGeneratedSplit("fixed")).toThrow(FixedSplitRefusedError);
  });

  it("accepts any other split", () => {
    expect(() => assertGeneratedSplit("held_out")).not.toThrow();
    expect(() => assertGeneratedSplit("synthetic")).not.toThrow();
  });
});

describe("syntheticCasesRequestSchema", () => {
  it("requires a split, a count from 1 to 100 and a period", () => {
    expect(syntheticCasesRequestSchema.safeParse(request()).success).toBe(true);
    expect(syntheticCasesRequestSchema.safeParse({ ...request(), split: undefined }).success).toBe(false);
    expect(syntheticCasesRequestSchema.safeParse({ ...request(), count: 0 }).success).toBe(false);
    expect(syntheticCasesRequestSchema.safeParse({ ...request(), count: 101 }).success).toBe(false);
    expect(syntheticCasesRequestSchema.safeParse({ ...request(), source: { spanQuery: "kind:tool" } }).success).toBe(false);
    expect(syntheticCasesRequestSchema.safeParse({ ...request(), source: { ...request().source, workspaceId: "x" } }).success).toBe(false);
  });
});

describe("seedOf", () => {
  it("takes the root's input and outcome and the tools in the order they were called", () => {
    expect(seedOf(agentTrace("t", "go"))).toEqual({
      traceId: "t",
      input: "go",
      tools: ["search_flights", "book_flight"],
      outcome: { status: "OK", output: "booked for t" },
    });
  });

  it("names a tool called twice once", () => {
    const tree = agentTrace("t", "go");
    tree.children.push(
      span({ spanId: "again", traceId: "t", parentSpanId: "t-root", startTimeUnixNano: "1700000000030000000", toolName: "search_flights" }),
    );
    expect(seedOf(tree).tools).toEqual(["search_flights", "book_flight"]);
  });
});

describe("parseVariation", () => {
  it("refuses an answer with a missing or extra field", () => {
    expect(() => parseVariation('{"persona":"p","constraints":[],"goal":"g"}')).toThrow();
    expect(() => parseVariation('{"persona":"p","constraints":[],"goal":"g","input":"i","extra":1}')).toThrow();
    expect(parseVariation('{"persona":"p","constraints":["c"],"goal":"g","input":"i"}')).toEqual({
      persona: "p",
      constraints: ["c"],
      goal: "g",
      input: "i",
    });
  });
});

/**
 * Runnable sample — record a Claude Code / loopzero-sdk run to LoopTrace in ≤ 10 lines.
 * Feed the buffered `SDKMessage` stream (+ the terminal `RunResult`) to `recordRun`; it translates
 * the run to OTLP and POSTs `/v1/traces`, where the `loopzero-sdk` adapter normalizes it.
 *
 * Run against a real engine (or the unified edge, with basePath `/v1/looptrace`):
 *   LOOPTRACE_BASE_URL=https://api.getloopscale.com LOOPTRACE_API_KEY=looptrace_live_… npx tsx examples/loopzero-record-run.ts
 */
import { recordRun, type SDKMessage, type LoopZeroRunResult } from "@looptrace/sdk";

const baseUrl = process.env["LOOPTRACE_BASE_URL"];
const apiKey = process.env["LOOPTRACE_API_KEY"];
if (!baseUrl || !apiKey) {
  console.log("Set LOOPTRACE_BASE_URL and LOOPTRACE_API_KEY to run this example against a real engine. Skipping.");
  process.exit(0);
}

// In real code these come from `for await (const msg of run.stream()) messages.push(msg)` + `run.wait()`.
const runId = "example-run-1";
const messages: SDKMessage[] = [
  { type: "system", subtype: "init", agent_id: "my-agent", run_id: runId, model: "claude-opus-4-8", tools: ["Bash"] },
  { type: "user", agent_id: "my-agent", run_id: runId, message: { role: "user", content: [{ type: "text", text: "List the files" }] } },
  { type: "tool_call", agent_id: "my-agent", run_id: runId, call_id: "c1", name: "Bash", status: "completed", args: { command: "ls" }, result: "file.txt\n" },
  { type: "assistant", agent_id: "my-agent", run_id: runId, message: { role: "assistant", content: [{ type: "text", text: "There is one file: file.txt" }] } },
  { type: "status", agent_id: "my-agent", run_id: runId, status: "FINISHED" },
];
const result: LoopZeroRunResult = { usage: { inputTokens: 210, outputTokens: 15 }, cost: { totalUsd: 0.0031 } };

await recordRun({ messages, result }, { baseUrl, apiKey /*, basePath: "/v1/looptrace" for the edge */ });
console.log(`Recorded run ${runId} to LoopTrace — open it in the Traces screen.`);

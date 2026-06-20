import { initLoopTrace, startAgent, recordToolCall } from "looptrace-sdk";

const endpoint = process.env["LOOPTRACE_ENDPOINT"] ?? "http://localhost:4318";
// loopscale:instrument:start — everything between the markers is the instrumentation a
// user writes; the M2 promise is that this body is ≤10 lines (enforced by the e2e).
const loopscale = initLoopTrace({ endpoint, serviceName: "example-agent" });
const traceId = await startAgent(loopscale.tracer, "checkout", async (span) => {
  span.setModel("gpt-4o").setProvider("openai").setUsage({ inputTokens: 12, outputTokens: 8 });
  recordToolCall(span, "search-products", { query: "running shoes" });
  return span.raw.spanContext().traceId;
});
await loopscale.shutdown();
// loopscale:instrument:end
console.log(`LOOPTRACE_TRACE_ID=${traceId}`); // for the e2e / curl to fetch the trace

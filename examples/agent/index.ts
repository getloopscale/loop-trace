import { initLoopTrace, startAgent, recordToolCall } from "looptrace-sdk";

const endpoint = process.env["LOOPTRACE_ENDPOINT"] ?? "http://localhost:4318";
const loopscale = initLoopTrace({ endpoint, serviceName: "example-agent" });
let traceId = "";
await startAgent(loopscale.tracer, "checkout", async (span) => {
  traceId = span.raw.spanContext().traceId;
  span.setModel("gpt-4o").setProvider("openai").setUsage({ inputTokens: 12, outputTokens: 8 });
  recordToolCall(span, "search-products", { query: "running shoes" });
});
await loopscale.shutdown();
console.log(`LOOPTRACE_TRACE_ID=${traceId}`); // for the e2e / curl to fetch the trace

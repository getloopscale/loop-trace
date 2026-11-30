/**
 * Runnable sample — read the observability time-series. Run against a real engine:
 *   LOOPTRACE_BASE_URL=https://api.getloopscale.com LOOPTRACE_API_KEY=looptrace_live_… npx tsx examples/observability.ts
 * Skips honestly (no crash) when the env is unset.
 */
import { LoopTraceReadClient, LoopTraceApiError } from "@looptrace/sdk";

const baseUrl = process.env["LOOPTRACE_BASE_URL"];
const apiKey = process.env["LOOPTRACE_API_KEY"];
if (!baseUrl || !apiKey) {
  console.log("Set LOOPTRACE_BASE_URL and LOOPTRACE_API_KEY to run this example against a real engine. Skipping.");
  process.exit(0);
}

const client = new LoopTraceReadClient({ baseUrl, apiKey });
try {
  const metrics = await client.observability({ range: "24h" });
  console.log(`Observability over ${metrics.range}:`);
  console.log(`  traffic buckets: ${metrics.traffic.length}`);
  console.log(`  latency buckets: ${metrics.latency.length}`);
} catch (err) {
  if (err instanceof LoopTraceApiError) {
    console.error(`Request failed: ${err.status} ${err.code} — ${err.message}`);
    process.exit(1);
  }
  throw err;
}

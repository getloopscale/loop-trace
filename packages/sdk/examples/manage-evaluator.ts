/**
 * Runnable sample — create a rule evaluator and run it. Run against a real engine:
 *   LOOPTRACE_BASE_URL=https://api.getloopscale.com LOOPTRACE_API_KEY=looptrace_live_… npx tsx examples/manage-evaluator.ts
 * Skips honestly (no crash) when the env is unset. Operates on a clearly-named example evaluator.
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
  // createEvaluator is idempotent (upsert by name) — safe to re-run.
  const evaluator = await client.createEvaluator({
    name: "sdk-example-errors",
    kind: "rule",
    config: { predicate: "status:error" },
  });
  console.log(`evaluator: ${evaluator.id} (${evaluator.name})`);

  const result = await client.runEvaluator(evaluator.id, { limit: 100 });
  console.log(`run wrote ${result.written} verdict(s), skipped ${result.skipped}`);
} catch (err) {
  if (err instanceof LoopTraceApiError) {
    console.error(`failed: ${err.status} ${err.code} — ${err.message}`);
    process.exit(1);
  }
  throw err;
}

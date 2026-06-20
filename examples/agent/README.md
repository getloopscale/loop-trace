# Example: instrument an agent in ≤10 lines

This shows the full LoopTrace onboarding: instrument a TS/Node agent and have its
spans ingested by LoopTrace.

## Run it

1. Start the stack (`docker compose up`) — the OTLP ingestion listens on `:4318`.
2. Run the example:

   ```bash
   LOOPTRACE_ENDPOINT=http://localhost:4318 pnpm tsx examples/agent/index.ts
   ```

3. It prints `LOOPTRACE_TRACE_ID=<id>`; open the trace:

   ```bash
   curl http://localhost:4318/v1/traces/<id>
   ```

## The ≤10-line instrumentation

```ts
import { initLoopTrace, startAgent, recordToolCall } from "looptrace-sdk";

const loopscale = initLoopTrace({ endpoint: "http://localhost:4318", serviceName: "example-agent" });
await startAgent(loopscale.tracer, "checkout", async (span) => {
  span.setModel("gpt-4o").setProvider("openai").setUsage({ inputTokens: 12, outputTokens: 8 });
  recordToolCall(span, "search-products", { query: "running shoes" });
});
await loopscale.shutdown(); // flushes buffered spans before exit
```

- `initLoopTrace` wires the OpenTelemetry tracer + OTLP exporter — no boilerplate.
- `startAgent` opens a `gen_ai` span; `setModel/setProvider/setUsage` emit the
  standard `gen_ai.*` attributes LoopTrace reads into typed columns.
- `recordToolCall` records a nested tool span.
- `await shutdown()` flushes — **always call it before the process exits**, or
  buffered spans are dropped.

import { describe, it, expect } from "vitest";
import { initLoopTrace } from "./sdk.js";
import { collectingExporter, failingExporter } from "./__fixtures__/collecting-exporter.js";

describe("initLoopTrace", () => {
  it("init_returns_tracer_and_shutdown", () => {
    const { exporter } = collectingExporter();
    const loopscale = initLoopTrace({ endpoint: "http://localhost:4318", serviceName: "t", exporter });
    expect(typeof loopscale.tracer.startSpan).toBe("function");
    expect(typeof loopscale.shutdown).toBe("function");
  });

  it("shutdown_flushes_buffered_spans_to_exporter", async () => {
    const { exporter, spans } = collectingExporter();
    const loopscale = initLoopTrace({ endpoint: "http://x", serviceName: "t", exporter });
    loopscale.tracer.startSpan("s").end();
    await loopscale.shutdown();
    expect(spans.map((s) => s.name)).toContain("s");
  });

  it("shutdown_resolves_even_when_exporter_flush_fails", async () => {
    // Fail-open (EC-2): a telemetry-backend outage at shutdown must not crash the app.
    const loopscale = initLoopTrace({ endpoint: "http://x", serviceName: "t", exporter: failingExporter() });
    loopscale.tracer.startSpan("s").end();
    await expect(loopscale.shutdown()).resolves.toBeUndefined();
  });
});

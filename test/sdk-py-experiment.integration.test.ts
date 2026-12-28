import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";

import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { RateLimiter } from "@looptrace/core";
import { createSpanRepository, migrateLatest } from "@looptrace/core/infra";
import { createApp } from "@looptrace/api";
import type pg from "pg";

import { serveEngine, type EngineServer } from "../packages/sdk/src/__fixtures__/engine-server.js";

// #79: the Python SDK's experiment runner against the real engine. The engine runs here, on a socket
// over this suite's Postgres; the Python side is `packages/sdk-py/tests/test_experiment_engine.py`,
// run with the stdlib `unittest` (no pip install), so the Postgres lane proves the Python path too.

const PG_URI = process.env["LOOPTRACE_PG_URI"];
const suite = PG_URI ? describe : describe.skip;
const SDK_PY = fileURLToPath(new URL("../packages/sdk-py", import.meta.url));

suite("Python runExperiment against the real engine (integration, #79)", () => {
  let pool: pg.Pool;
  let server: EngineServer;

  beforeAll(async () => {
    const made = createSpanRepository(PG_URI as string);
    pool = made.pool;
    await migrateLatest(pool);
    const app = createApp(made.repo, undefined, {}, undefined, undefined, undefined, {
      spanRepo: made.repo,
      evaluatorRepo: { listEvaluators: async () => [] } as never,
      chat: null,
      judge: null,
      limiter: new RateLimiter(1000),
    });
    server = await serveEngine(app);
  });

  afterAll(async () => {
    await server.close();
    await pool.end();
  });

  it("runs the Python engine tests, and none of them skips", async () => {
    // Asynchronous on purpose: the engine answers the Python process from this event loop.
    const child = spawn("python3", ["-m", "unittest", "-v", "tests.test_experiment_engine"], {
      cwd: SDK_PY,
      env: {
        ...process.env,
        PYTHONPATH: `${SDK_PY}/src`,
        LOOPTRACE_E2E_URL: server.url,
        LOOPTRACE_E2E_KEY: "looptrace_live_experiment",
      },
      timeout: 60_000,
    });
    let report = "";
    child.stdout.on("data", (chunk: Buffer) => (report += chunk.toString()));
    child.stderr.on("data", (chunk: Buffer) => (report += chunk.toString()));
    const status = await new Promise<number | null>((resolve, reject) => {
      child.once("error", reject);
      child.once("close", resolve);
    });
    expect(status, report).toBe(0);
    expect(report).toMatch(/Ran 2 tests/);
    expect(report).not.toMatch(/skipped/);
  }, 90_000);
});

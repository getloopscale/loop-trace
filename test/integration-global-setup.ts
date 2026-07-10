import { PostgreSqlContainer, type StartedPostgreSqlContainer } from "@testcontainers/postgresql";

/**
 * M97 (audit B-M4) — vitest globalSetup for the integration suite. When `LOOPTRACE_PG_URI` is NOT
 * set, spin ONE ephemeral Postgres via Testcontainers and expose its URI so every
 * `*.integration.test.ts` (which gates on `LOOPTRACE_PG_URI` and self-skips when absent) actually
 * runs — `pnpm test:integration` never silently skips the query layer. When the env var IS set
 * (local dev with a docker-compose PG, or CI providing its own), that fast path is honored and no
 * container is started. The container is session-scoped (started once, reused across all files).
 */
let container: StartedPostgreSqlContainer | undefined;

export async function setup(): Promise<void> {
  if (process.env["LOOPTRACE_PG_URI"]) return; // fast path — respect an externally-provided PG
  container = await new PostgreSqlContainer("postgres:16-alpine").start();
  // Every worker process forks AFTER globalSetup, inheriting this env var.
  process.env["LOOPTRACE_PG_URI"] = container.getConnectionUri();
  process.env["LOOPTRACE_PG_URI_TESTCONTAINER"] = "1"; // marker so teardown knows we own it
}

export async function teardown(): Promise<void> {
  if (container) {
    await container.stop();
    container = undefined;
  }
}

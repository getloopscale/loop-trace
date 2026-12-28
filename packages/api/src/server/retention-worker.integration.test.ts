import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import pg from "pg";
import { tenantScopedPool, spanRepoFromPool, withWorkspaceScope } from "@looptrace/core/infra";

import { main as pruneCli } from "../bin/prune.js";
import { bootstrap } from "./index.js";

/**
 * The scheduled retention sweep, run through `bootstrap` as the server runs it (#8, #18).
 *
 * Retention spans every workspace, so it cannot go through the workspace-scoped pool that
 * serves requests (#8), and where the database owner is confined by row level security, as
 * on the platform's PostgreSQL, it needs the `looptrace_worker` role that migration 0033
 * names (#18). Each case builds its own database: one where the server connects as a
 * superuser, and one where it connects as an owner that is not one, with a worker role
 * that is a member of the owner. Gated by LOOPTRACE_PG_URI, which must be a superuser: it
 * creates the databases and roles.
 */
const PG_URI = process.env["LOOPTRACE_PG_URI"];
const suite = PG_URI ? describe : describe.skip;

const SWEEP_MS = 6 * 3_600_000;
const OWNER = "lt_retention_owner";
const WORKER = "looptrace_worker";
const PASSWORD = "retention-it";
const WORKSPACES = ["ws-retention-a", "ws-retention-b"];

function uriFor(database: string, role?: string): string {
  const parsed = new URL(PG_URI as string);
  parsed.pathname = `/${database}`;
  if (role !== undefined) {
    parsed.username = role;
    parsed.password = PASSWORD;
  }
  return parsed.toString();
}

async function recreateDatabase(admin: pg.Pool, name: string, owner?: string): Promise<void> {
  await admin.query(`DROP DATABASE IF EXISTS ${name} WITH (FORCE)`);
  await admin.query(`CREATE DATABASE ${name}${owner === undefined ? "" : ` OWNER ${owner}`}`);
}

/** One stale and one fresh trace in each workspace, written through the scoped pool. */
async function seed(uri: string): Promise<pg.Pool> {
  const raw = new pg.Pool({ connectionString: uri, max: 2 });
  const repo = spanRepoFromPool(tenantScopedPool(raw));
  for (const ws of WORKSPACES) {
    await withWorkspaceScope(ws, async () => {
      for (const age of ["old", "new"]) {
        await repo.save(
          [{
            spanId: `${ws}-${age}`,
            traceId: `${ws}-${age}`,
            name: "op",
            startTimeUnixNano: "1700000000000000000",
            endTimeUnixNano: "1700000000100000000",
          }],
          ws,
        );
      }
    });
  }
  return raw;
}

/** The trace ids left in the database, read as the superuser so no policy hides one. */
async function remainingTraces(database: string): Promise<string[]> {
  const admin = new pg.Pool({ connectionString: uriFor(database), max: 1 });
  try {
    const res = await admin.query<{ trace_id: string }>("SELECT trace_id FROM traces ORDER BY trace_id");
    return res.rows.map((r) => r.trace_id);
  } finally {
    await admin.end();
  }
}

async function backdateOldTraces(database: string): Promise<void> {
  const admin = new pg.Pool({ connectionString: uriFor(database), max: 1 });
  try {
    await admin.query("UPDATE traces SET updated_at = now() - interval '100 days' WHERE trace_id LIKE '%-old'");
  } finally {
    await admin.end();
  }
}

/** Runs the sweep bootstrap scheduled and waits until it logs an outcome. */
async function runScheduledSweep(
  setI: { mock: { calls: unknown[][] } },
  logs: string[],
): Promise<Record<string, unknown>> {
  const call = setI.mock.calls.find(([, ms]) => ms === SWEEP_MS);
  expect(call, "bootstrap scheduled no retention sweep").toBeDefined();
  (call?.[0] as () => void)();
  for (let i = 0; i < 100; i += 1) {
    const outcome = logs
      .map((line) => JSON.parse(line) as Record<string, unknown>)
      .find((e) => e["msg"] === "pruned" || e["msg"] === "retention sweep failed");
    if (outcome !== undefined) return outcome;
    await new Promise((r) => setTimeout(r, 100));
  }
  throw new Error("the retention sweep logged no outcome in 10 s");
}

suite("retention sweep across workspaces (integration, #8 #18)", () => {
  let admin: pg.Pool;
  const logs: string[] = [];

  beforeAll(async () => {
    admin = new pg.Pool({ connectionString: PG_URI as string, max: 2 });
    for (const role of [OWNER, WORKER]) {
      const exists = await admin.query("SELECT 1 FROM pg_roles WHERE rolname = $1", [role]);
      // Another suite may have created the role with its own password: set ours either way.
      const verb = exists.rowCount === 0 ? "CREATE" : "ALTER";
      await admin.query(`${verb} ROLE ${role} LOGIN PASSWORD '${PASSWORD}' NOSUPERUSER NOBYPASSRLS`);
    }
  });

  afterEach(() => {
    delete process.env["LOOPTRACE_RETENTION_DAYS"];
    delete process.env["LOOPTRACE_WORKER_PG_URI"];
    logs.length = 0;
    vi.restoreAllMocks();
  });

  afterAll(async () => {
    await admin.end();
  });

  function captureLogs(): void {
    vi.spyOn(console, "error").mockImplementation((line: unknown) => {
      logs.push(String(line));
    });
  }

  it("prunes stale traces in every workspace when the server connects as a superuser", async () => {
    await recreateDatabase(admin, "lt_retention_super");
    const uri = uriFor("lt_retention_super");
    process.env["LOOPTRACE_RETENTION_DAYS"] = "30";
    const setI = vi.spyOn(global, "setInterval");
    captureLogs();
    const { stop, pool } = await bootstrap(uri);
    const seeded = await seed(uri);
    try {
      await backdateOldTraces("lt_retention_super");

      const outcome = await runScheduledSweep(setI, logs);

      expect(outcome["msg"], JSON.stringify(outcome)).toBe("pruned");
      expect(outcome["tracesDeleted"]).toBe(2);
      expect(await remainingTraces("lt_retention_super")).toEqual(WORKSPACES.map((ws) => `${ws}-new`));
    } finally {
      stop();
      await seeded.end();
      await pool.end();
    }
  });

  it("prunes every workspace as looptrace_worker when the owner is confined by row security", async () => {
    await admin.query(`GRANT ${OWNER} TO ${WORKER}`);
    await recreateDatabase(admin, "lt_retention_rls", OWNER);
    const ownerUri = uriFor("lt_retention_rls", OWNER);
    process.env["LOOPTRACE_RETENTION_DAYS"] = "30";
    process.env["LOOPTRACE_WORKER_PG_URI"] = uriFor("lt_retention_rls", WORKER);
    const setI = vi.spyOn(global, "setInterval");
    captureLogs();
    const { stop, pool } = await bootstrap(ownerUri);
    const seeded = await seed(ownerUri);
    try {
      await backdateOldTraces("lt_retention_rls");

      const outcome = await runScheduledSweep(setI, logs);

      expect(outcome["msg"], JSON.stringify(outcome)).toBe("pruned");
      expect(outcome["tracesDeleted"]).toBe(2);
      expect(await remainingTraces("lt_retention_rls")).toEqual(WORKSPACES.map((ws) => `${ws}-new`));
    } finally {
      stop();
      await seeded.end();
      await pool.end();
    }
  });

  it("prunes as looptrace_worker on a database migrated before the role existed", async () => {
    // Migrations 0033 and 0035 create the worker's policies only when the role exists, and
    // the platform may create it after looptrace first migrated. Dropping them here leaves
    // the database in that state; the server has to restore them at boot.
    await admin.query(`GRANT ${OWNER} TO ${WORKER}`);
    await recreateDatabase(admin, "lt_retention_late", OWNER);
    const ownerUri = uriFor("lt_retention_late", OWNER);
    captureLogs();
    const first = await bootstrap(ownerUri);
    first.stop();
    await first.pool.end();
    const asSuperuser = new pg.Pool({ connectionString: uriFor("lt_retention_late"), max: 1 });
    try {
      const dropped = await asSuperuser.query<{ sql: string }>(
        `SELECT format('DROP POLICY %I ON %s', polname, polrelid::regclass) AS sql
           FROM pg_policy WHERE polname LIKE '%\\_worker\\_cross\\_workspace'`,
      );
      expect(dropped.rowCount).toBeGreaterThan(0);
      for (const { sql } of dropped.rows) await asSuperuser.query(sql);
    } finally {
      await asSuperuser.end();
    }
    process.env["LOOPTRACE_RETENTION_DAYS"] = "30";
    process.env["LOOPTRACE_WORKER_PG_URI"] = uriFor("lt_retention_late", WORKER);
    const setI = vi.spyOn(global, "setInterval");
    const { stop, pool } = await bootstrap(ownerUri);
    const seeded = await seed(ownerUri);
    try {
      await backdateOldTraces("lt_retention_late");

      const outcome = await runScheduledSweep(setI, logs);

      expect(outcome["msg"], JSON.stringify(outcome)).toBe("pruned");
      expect(outcome["tracesDeleted"]).toBe(2);
      expect(await remainingTraces("lt_retention_late")).toEqual(WORKSPACES.map((ws) => `${ws}-new`));
    } finally {
      stop();
      await seeded.end();
      await pool.end();
    }
  });

  it("the prune command prunes every workspace as looptrace_worker", async () => {
    await admin.query(`GRANT ${OWNER} TO ${WORKER}`);
    await recreateDatabase(admin, "lt_retention_cli", OWNER);
    const ownerUri = uriFor("lt_retention_cli", OWNER);
    captureLogs();
    const { stop, pool } = await bootstrap(ownerUri);
    stop();
    await pool.end();
    const seeded = await seed(ownerUri);
    await seeded.end();
    await backdateOldTraces("lt_retention_cli");
    process.env["LOOPTRACE_PG_URI"] = ownerUri;
    process.env["LOOPTRACE_WORKER_PG_URI"] = uriFor("lt_retention_cli", WORKER);
    process.env["LOOPTRACE_RETENTION_DAYS"] = "30";

    try {
      await pruneCli();
    } finally {
      delete process.env["LOOPTRACE_PG_URI"];
    }

    expect(await remainingTraces("lt_retention_cli")).toEqual(WORKSPACES.map((ws) => `${ws}-new`));
  });

  it("refuses to start when retention is on and the owner is confined with no worker", async () => {
    await recreateDatabase(admin, "lt_retention_confined", OWNER);
    process.env["LOOPTRACE_RETENTION_DAYS"] = "30";
    captureLogs();

    await expect(bootstrap(uriFor("lt_retention_confined", OWNER))).rejects.toThrow(
      /retention cannot run as lt_retention_owner/u,
    );
  });
});

/**
 * Tenant isolation — proof that the database enforces it.
 *
 * WHY THIS FILE PROVISIONS ITS OWN ROLE. The rest of the integration suite
 * connects as the database owner (usually a superuser), and both are exempt
 * from Row Level Security — a superuser unconditionally, an owner unless FORCE
 * is set. Tests running that way can show that migration 0033 broke nothing;
 * they cannot show that it protects anything.
 *
 * The engine audit of 2026-08-14 found exactly that trap: a test asserting
 * tenant isolation over a connection that structurally could not be isolated,
 * green for five months over a property nobody had measured. So this file
 * creates a NON-SUPERUSER, NON-OWNER role and measures through it, and fails
 * loudly if that role turns out to be able to bypass RLS anyway.
 *
 * Traces carry prompts, tool arguments and model output — a cross-workspace
 * read here leaks conversations, which is why this file exists at all.
 *
 * @see migrations/0033_rls_fail_closed.sql
 */
import pg from "pg";
import { drizzle } from "drizzle-orm/node-postgres";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { DrizzleSpanRepository } from "./observability/drizzle-span-repository.js";
import { tenantScopedPool } from "./tenant-scoped-pool.js";
import { WorkspaceScopeError, withWorkspaceScope } from "./workspace-scope.js";

const PG_URI = process.env["LOOPTRACE_PG_URI"];
const suite = PG_URI ? describe : describe.skip;

const APP_ROLE = "looptrace_app_rls_test";
const APP_PASSWORD = "rls-test";
const WS_A = "ws-rls-a";
const WS_B = "ws-rls-b";

let owner: pg.Pool;
let restrictedRaw: pg.Pool;
let scoped: pg.Pool;

function uriForRole(uri: string, role: string, password: string): string {
  const parsed = new URL(uri);
  parsed.username = role;
  parsed.password = password;
  return parsed.toString();
}

/** Drops the test role, first releasing the grants that would block it. */
async function dropRole(pool: pg.Pool): Promise<void> {
  const exists = await pool.query(`SELECT 1 FROM pg_roles WHERE rolname = $1`, [APP_ROLE]);
  if (exists.rowCount === 0) return;
  await pool.query(`DROP OWNED BY ${APP_ROLE}`);
  await pool.query(`DROP ROLE IF EXISTS ${APP_ROLE}`);
}

suite("tenant isolation is enforced by PostgreSQL", () => {
  beforeAll(async () => {
    owner = new pg.Pool({ connectionString: PG_URI as string, max: 4 });

    await dropRole(owner);
    await owner.query(
      `CREATE ROLE ${APP_ROLE} LOGIN PASSWORD '${APP_PASSWORD}' NOSUPERUSER NOBYPASSRLS`,
    );
    await owner.query(`GRANT USAGE ON SCHEMA public TO ${APP_ROLE}`);
    await owner.query(
      `GRANT SELECT, INSERT, UPDATE, DELETE ON ALL TABLES IN SCHEMA public TO ${APP_ROLE}`,
    );
    await owner.query(`GRANT USAGE, SELECT ON ALL SEQUENCES IN SCHEMA public TO ${APP_ROLE}`);

    for (const ws of [WS_A, WS_B]) {
      await owner.query(
        `INSERT INTO workspaces (id, name) VALUES ($1, $2) ON CONFLICT (id) DO NOTHING`,
        [ws, `workspace ${ws}`],
      );
      await owner.query(
        `INSERT INTO sessions (session_id, workspace_id, first_seen_at, last_seen_at)
         VALUES ($1, $2, now(), now())
         ON CONFLICT DO NOTHING`,
        [`sess-${ws}`, ws],
      );
    }

    const appUri = uriForRole(PG_URI as string, APP_ROLE, APP_PASSWORD);
    restrictedRaw = new pg.Pool({ connectionString: appUri, max: 4 });
    scoped = tenantScopedPool(new pg.Pool({ connectionString: appUri, max: 4 }));
  }, 120_000);

  afterAll(async () => {
    await restrictedRaw?.end();
    await scoped?.end();
    await owner.query(`DELETE FROM sessions WHERE session_id IN ($1, $2)`, [
      `sess-${WS_A}`,
      `sess-${WS_B}`,
    ]);
    await owner.query(`DELETE FROM workspaces WHERE id IN ($1, $2)`, [WS_A, WS_B]);
    await dropRole(owner).catch(() => undefined);
    await owner.end();
  });

  it("the test role can actually be bound by RLS (guards against a vacuous suite)", async () => {
    const { rows } = await restrictedRaw.query<{ bypass: boolean; superuser: boolean }>(
      `SELECT rolbypassrls AS bypass, rolsuper AS superuser
         FROM pg_roles WHERE rolname = current_user`,
    );
    expect(rows[0]?.bypass, "the role must not hold BYPASSRLS").toBe(false);
    expect(rows[0]?.superuser, "a superuser bypasses RLS unconditionally").toBe(false);

    const own = await restrictedRaw.query<{ is_owner: boolean }>(
      `SELECT pg_get_userbyid(relowner) = current_user AS is_owner
         FROM pg_class WHERE relname = 'sessions'`,
    );
    expect(own.rows[0]?.is_owner, "an owner is exempt from its own policies").toBe(false);
  });

  it("a request scoped to one workspace reads only that workspace", async () => {
    const seen = await withWorkspaceScope(WS_A, async () => {
      const { rows } = await scoped.query<{ workspace_id: string }>(
        `SELECT workspace_id FROM sessions WHERE session_id IN ($1, $2)`,
        [`sess-${WS_A}`, `sess-${WS_B}`],
      );
      return rows.map((r) => r.workspace_id);
    });
    expect(seen).toEqual([WS_A]);
  });

  it("searching traces by span name under the restricted role finds only its own workspace", async () => {
    // looptrace#25 searches the span name as well as its content. Through the role production
    // uses, the name match must stay inside the requesting workspace, even when the request
    // names another one.
    const seed = new DrizzleSpanRepository(drizzle(owner));
    const named = (ws: string) => ({
      spanId: `span-${ws}`,
      traceId: `trace-name-${ws}`,
      name: "acceptance geography question",
      startTimeUnixNano: "1700000000000000000",
      endTimeUnixNano: "1700000000100000000",
    });
    await seed.save([named(WS_A)], WS_A);
    await seed.save([named(WS_B)], WS_B);

    try {
      const { own, forged } = await withWorkspaceScope(WS_A, async () => {
        const repo = new DrizzleSpanRepository(drizzle(scoped));
        const ownList = await repo.listTraces({ q: "geography" }, WS_A);
        const forgedList = await repo.listTraces({ q: "geography" }, WS_B);
        return { own: ownList.traces.map((t) => t.traceId), forged: forgedList.traces.map((t) => t.traceId) };
      });

      expect(own).toEqual([`trace-name-${WS_A}`]);
      expect(forged).toEqual([]);
    } finally {
      await owner.query(`DELETE FROM spans WHERE trace_id IN ($1, $2)`, [`trace-name-${WS_A}`, `trace-name-${WS_B}`]);
      await owner.query(`DELETE FROM traces WHERE trace_id IN ($1, $2)`, [`trace-name-${WS_A}`, `trace-name-${WS_B}`]);
    }
  });

  it("latency of GenAI spans under the restricted role counts only its own workspace", async () => {
    // looptrace#26 classifies model calls with the derived span kind, which reads child spans.
    // Through the role production uses, each workspace sees only its own model calls: A has an
    // 800ms call, B a 5s one, so A's p99 cannot reach B's.
    const seed = new DrizzleSpanRepository(drizzle(owner));
    const call = (ws: string, endNs: string) => [
      { spanId: `root-lat-${ws}`, traceId: `trace-lat-${ws}`, name: "agent", startTimeUnixNano: "1700000000000000000", endTimeUnixNano: "1700000009000000000" },
      { spanId: `chat-lat-${ws}`, traceId: `trace-lat-${ws}`, parentSpanId: `root-lat-${ws}`, name: "chat gpt-4o-mini", model: "gpt-4o-mini", startTimeUnixNano: "1700000000000000000", endTimeUnixNano: endNs },
    ];
    await seed.save(call(WS_A, "1700000000800000000"), WS_A);
    await seed.save(call(WS_B, "1700000005000000000"), WS_B);

    try {
      const latency = await withWorkspaceScope(WS_A, async () =>
        (await new DrizzleSpanRepository(drizzle(scoped)).aggregateObservability("24h", WS_A)).latency,
      );

      expect(latency).toHaveLength(1);
      expect(latency[0]!.p50Ms).toBeGreaterThan(700);
      expect(latency[0]!.p99Ms).toBeLessThan(1000);
    } finally {
      const ids = [`trace-lat-${WS_A}`, `trace-lat-${WS_B}`];
      await owner.query(`DELETE FROM spans WHERE trace_id = ANY($1)`, [ids]);
      await owner.query(`DELETE FROM traces WHERE trace_id = ANY($1)`, [ids]);
    }
  });

  it("a statement with no workspace context is refused before reaching the database", async () => {
    await expect(scoped.query(`SELECT workspace_id FROM sessions`)).rejects.toBeInstanceOf(
      WorkspaceScopeError,
    );
  });

  it("the database refuses an unscoped read even on a raw connection", async () => {
    const { rows } = await restrictedRaw.query(`SELECT workspace_id FROM sessions`);
    expect(rows).toHaveLength(0);
  });

  it("a request cannot write a session into another workspace", async () => {
    await expect(
      withWorkspaceScope(WS_A, async () => {
        await scoped.query(
          `INSERT INTO sessions (session_id, workspace_id, first_seen_at, last_seen_at)
           VALUES ($1, $2, now(), now())`,
          ["sess-forged", WS_B],
        );
      }),
    ).rejects.toThrow(/row-level security/i);
  });

  it("a request cannot update or delete another workspace rows", async () => {
    const { updated, deleted } = await withWorkspaceScope(WS_A, async () => {
      const u = await scoped.query(`UPDATE sessions SET last_seen_at = now() WHERE session_id = $1`, [
        `sess-${WS_B}`,
      ]);
      const d = await scoped.query(`DELETE FROM sessions WHERE session_id = $1`, [`sess-${WS_B}`]);
      return { updated: u.rowCount ?? 0, deleted: d.rowCount ?? 0 };
    });
    expect(updated).toBe(0);
    expect(deleted).toBe(0);

    // Verified from outside the policy so a filtered read cannot fake success.
    const survivor = await owner.query(`SELECT 1 FROM sessions WHERE session_id = $1`, [
      `sess-${WS_B}`,
    ]);
    expect(survivor.rowCount).toBe(1);
  });

  it("a connection released with a transaction open is rolled back before it is reused", async () => {
    await withWorkspaceScope(WS_A, async () => {
      const client = await scoped.connect();
      await client.query("BEGIN");
      await client.query(
        `INSERT INTO sessions (session_id, workspace_id, first_seen_at, last_seen_at)
         VALUES ($1, $2, now(), now())`,
        ["sess-left-open", WS_A],
      );
      client.release();
    });

    // Every connection of the pool is borrowed at once, so the one left open is among them.
    const seen = await Promise.all(
      Array.from({ length: 4 }, () =>
        withWorkspaceScope(WS_B, async () => {
          const client = await scoped.connect();
          try {
            const { rows } = await client.query<{ workspace_id: string }>(
              `SELECT workspace_id FROM sessions WHERE session_id IN ($1, $2, $3)`,
              [`sess-${WS_A}`, `sess-${WS_B}`, "sess-left-open"],
            );
            return rows.map((r) => r.workspace_id);
          } finally {
            client.release();
          }
        }),
      ),
    );
    expect(seen).toEqual([[WS_B], [WS_B], [WS_B], [WS_B]]);

    const left = await owner.query(`SELECT 1 FROM sessions WHERE session_id = $1`, [
      "sess-left-open",
    ]);
    expect(left.rowCount).toBe(0);
  });

  it("a callback-style query outside a transaction is refused instead of running unscoped", async () => {
    await withWorkspaceScope(WS_A, async () => {
      const client = await scoped.connect();
      try {
        const callbackStyle = client.query.bind(client) as unknown as (
          text: string,
          done: () => void,
        ) => Promise<unknown>;
        await expect(
          callbackStyle(`SELECT workspace_id FROM sessions`, () => undefined),
        ).rejects.toBeInstanceOf(WorkspaceScopeError);
      } finally {
        client.release();
      }
    });
  });

  it("the credential table stays readable without a scope, and that is deliberate", async () => {
    // Credential resolution DISCOVERS the workspace, so it runs before any scope
    // exists. Policing that table by workspace would be circular and would fail
    // every login closed. Asserted here so the exemption stays a decision rather
    // than drifting into an oversight nobody notices.
    const { rows } = await restrictedRaw.query<{ enabled: boolean }>(
      `SELECT relrowsecurity AS enabled FROM pg_class WHERE relname = 'looptrace_api_keys'`,
    );
    expect(rows[0]?.enabled).toBe(false);
  });
});

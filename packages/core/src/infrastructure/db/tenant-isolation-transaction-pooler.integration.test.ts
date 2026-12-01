/**
 * Tenant isolation behind a transaction pooler.
 *
 * `tenant-isolation-rls` proves the policies bind when the service owns its connections.
 * This file proves the workspace of a request still reaches every statement when a
 * PgBouncer in transaction mode sits in between, where a client connection maps to a
 * different server connection at each transaction. A workspace kept as a session setting
 * does not survive that: the statement after it can run where the setting was never made,
 * or where another request made its own.
 *
 * The pooler is real (see `packages/core/test/transaction-pooler.ts`) and holds two server
 * connections, so the requests below cannot each get one.
 */
import { fileURLToPath } from 'node:url';

import { drizzle } from 'drizzle-orm/node-postgres';
import { migrate } from 'drizzle-orm/node-postgres/migrator';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import {
  POOLER_SERVER_CONNECTIONS,
  startTransactionPooler,
  type TransactionPooler,
} from '../../../test/transaction-pooler.js';
import { tenantScopedPool } from './tenant-scoped-pool.js';
import { withWorkspaceScope } from './workspace-scope.js';

const PG_URI = process.env['LOOPTRACE_PG_URI'];
const suite = PG_URI ? describe : describe.skip;
const MIGRATIONS = fileURLToPath(new URL('./migrations', import.meta.url));

const APP_ROLE = 'looptrace_app_pooled_test';
const APP_PASSWORD = 'pooled-test';
const WORKSPACES = ['ws-pooled-a', 'ws-pooled-b'] as const;
const SESSIONS_PER_WORKSPACE = 3;
const INTERLEAVED_REQUESTS = 200;

let owner: pg.Pool;
let pooler: TransactionPooler;
let pooledRaw: pg.Pool;
let scoped: pg.Pool;

async function dropRole(pool: pg.Pool): Promise<void> {
  const exists = await pool.query(`SELECT 1 FROM pg_roles WHERE rolname = $1`, [APP_ROLE]);
  if (exists.rowCount === 0) return;
  await pool.query(`DROP OWNED BY ${APP_ROLE}`);
  await pool.query(`DROP ROLE IF EXISTS ${APP_ROLE}`);
}

function sessionIds(workspace: string): string[] {
  return Array.from({ length: SESSIONS_PER_WORKSPACE }, (_, i) => `sess-${workspace}-${i}`);
}

suite('tenant isolation holds behind a transaction pooler', () => {
  beforeAll(async () => {
    owner = new pg.Pool({ connectionString: PG_URI as string, max: 4 });
    // Applied here so the file does not depend on another one having run first.
    await migrate(drizzle(owner), { migrationsFolder: MIGRATIONS });
    await dropRole(owner);
    await owner.query(
      `CREATE ROLE ${APP_ROLE} LOGIN PASSWORD '${APP_PASSWORD}' NOSUPERUSER NOBYPASSRLS`,
    );
    await owner.query(`GRANT USAGE ON SCHEMA public TO ${APP_ROLE}`);
    await owner.query(
      `GRANT SELECT, INSERT, UPDATE, DELETE ON ALL TABLES IN SCHEMA public TO ${APP_ROLE}`,
    );
    for (const ws of WORKSPACES) {
      await owner.query(
        `INSERT INTO workspaces (id, name) VALUES ($1, $2) ON CONFLICT (id) DO NOTHING`,
        [ws, `workspace ${ws}`],
      );
      for (const id of sessionIds(ws)) {
        await owner.query(
          `INSERT INTO sessions (session_id, workspace_id, first_seen_at, last_seen_at)
           VALUES ($1, $2, now(), now())
           ON CONFLICT DO NOTHING`,
          [id, ws],
        );
      }
    }

    pooler = await startTransactionPooler(PG_URI as string, APP_ROLE, APP_PASSWORD);
    pooledRaw = new pg.Pool({ connectionString: pooler.uri, max: 20 });
    scoped = tenantScopedPool(new pg.Pool({ connectionString: pooler.uri, max: 20 }));
  }, 120_000);

  afterAll(async () => {
    await pooledRaw?.end();
    await scoped?.end();
    pooler?.stop();
    await owner.query(`DELETE FROM sessions WHERE workspace_id = ANY($1)`, [[...WORKSPACES]]);
    await owner.query(`DELETE FROM workspaces WHERE id = ANY($1)`, [[...WORKSPACES]]);
    await dropRole(owner).catch(() => undefined);
    await owner.end();
  });

  it('the pooler really shares server connections between clients (guards against a vacuous suite)', async () => {
    const pids = await Promise.all(
      Array.from({ length: 20 }, async () => {
        const { rows } = await pooledRaw.query<{ pid: number }>(`SELECT pg_backend_pid() AS pid`);
        return rows[0]?.pid;
      }),
    );
    const distinct = new Set(pids);
    expect(distinct.size).toBeGreaterThan(0);
    expect(distinct.size).toBeLessThanOrEqual(POOLER_SERVER_CONNECTIONS);

    const role = await pooledRaw.query<{ bypass: boolean; superuser: boolean }>(
      `SELECT rolbypassrls AS bypass, rolsuper AS superuser FROM pg_roles WHERE rolname = current_user`,
    );
    expect(role.rows[0]).toEqual({ bypass: false, superuser: false });
  });

  it('interleaved requests of two workspaces each read all of their rows and none of the other', async () => {
    const results = await Promise.all(
      Array.from({ length: INTERLEAVED_REQUESTS }, async (_, i) => {
        const ws = WORKSPACES[i % WORKSPACES.length] as string;
        const seen = await withWorkspaceScope(ws, async () => {
          const { rows } = await scoped.query<{ session_id: string; workspace_id: string }>(
            `SELECT session_id, workspace_id FROM sessions WHERE workspace_id = ANY($1) ORDER BY session_id`,
            [[...WORKSPACES]],
          );
          return rows;
        });
        return { ws, seen };
      }),
    );

    const foreign = results.filter((r) => r.seen.some((row) => row.workspace_id !== r.ws));
    const incomplete = results.filter(
      (r) => r.seen.filter((row) => row.workspace_id === r.ws).length !== SESSIONS_PER_WORKSPACE,
    );
    expect(foreign.length, 'requests that read a row of the other workspace').toBe(0);
    expect(incomplete.length, 'requests that did not read all of their own rows').toBe(0);
  });

  it('a caller transaction on a checked-out connection keeps its workspace for every statement', async () => {
    const results = await Promise.all(
      Array.from({ length: 40 }, async (_, i) => {
        const ws = WORKSPACES[i % WORKSPACES.length] as string;
        return withWorkspaceScope(ws, async () => {
          const client = await scoped.connect();
          try {
            await client.query('BEGIN');
            const first = await client.query<{ workspace_id: string }>(
              `SELECT workspace_id FROM sessions WHERE workspace_id = ANY($1)`,
              [[...WORKSPACES]],
            );
            const second = await client.query<{ workspace_id: string }>(
              `SELECT workspace_id FROM sessions WHERE workspace_id = ANY($1)`,
              [[...WORKSPACES]],
            );
            await client.query('COMMIT');
            return { ws, rows: [...first.rows, ...second.rows] };
          } finally {
            client.release();
          }
        });
      }),
    );
    for (const r of results) {
      expect(r.rows.map((row) => row.workspace_id)).toEqual(
        Array.from({ length: SESSIONS_PER_WORKSPACE * 2 }, () => r.ws),
      );
    }
  });

  it('standalone statements on a checked-out connection each carry the workspace', async () => {
    const results = await Promise.all(
      Array.from({ length: 40 }, async (_, i) => {
        const ws = WORKSPACES[i % WORKSPACES.length] as string;
        return withWorkspaceScope(ws, async () => {
          const client = await scoped.connect();
          try {
            const first = await client.query<{ workspace_id: string }>(
              `SELECT workspace_id FROM sessions WHERE workspace_id = ANY($1)`,
              [[...WORKSPACES]],
            );
            const second = await client.query<{ workspace_id: string }>(
              `SELECT workspace_id FROM sessions WHERE workspace_id = ANY($1)`,
              [[...WORKSPACES]],
            );
            return { ws, rows: [...first.rows, ...second.rows] };
          } finally {
            client.release();
          }
        });
      }),
    );
    for (const r of results) {
      expect(r.rows.map((row) => row.workspace_id)).toEqual(
        Array.from({ length: SESSIONS_PER_WORKSPACE * 2 }, () => r.ws),
      );
    }
  });

  it('a failed statement rolls its transaction back and the next request still reads its rows', async () => {
    await expect(
      withWorkspaceScope(WORKSPACES[0], () => scoped.query(`SELECT 1 FROM table_that_does_not_exist`)),
    ).rejects.toThrow(/does not exist/);

    const { rows } = await withWorkspaceScope(WORKSPACES[1], () =>
      scoped.query<{ workspace_id: string }>(
        `SELECT workspace_id FROM sessions WHERE workspace_id = ANY($1)`,
        [[...WORKSPACES]],
      ),
    );
    expect(rows.map((row) => row.workspace_id)).toEqual(
      Array.from({ length: SESSIONS_PER_WORKSPACE }, () => WORKSPACES[1]),
    );
  });

  it('no workspace is left on the server connections after the requests end', async () => {
    const settings = await Promise.all(
      Array.from({ length: 20 }, async () => {
        const { rows } = await pooledRaw.query<{ workspace: string | null }>(
          `SELECT current_setting('app.workspace_id', true) AS workspace`,
        );
        return rows[0]?.workspace ?? '';
      }),
    );
    expect(settings.filter((value) => value !== '')).toEqual([]);

    const { rows } = await pooledRaw.query(`SELECT 1 FROM sessions`);
    expect(rows).toHaveLength(0);
  });
});

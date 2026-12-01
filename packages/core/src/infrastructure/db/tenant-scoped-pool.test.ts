import { describe, expect, it } from 'vitest';
import type { Pool } from 'pg';

import { tenantScopedPool } from './tenant-scoped-pool.js';
import { withWorkspaceScope, WorkspaceScopeError } from './workspace-scope.js';

/** A pool whose one connection records the statements it is sent, in order. */
function recordingPool(): { pool: Pool; sent: string[] } {
  const sent: string[] = [];
  const client = {
    query(first: unknown) {
      const text =
        typeof first === 'string' ? first : (first as { text?: string }).text ?? '<no text>';
      sent.push(text);
      return Promise.resolve({ rows: [], rowCount: 0 });
    },
    escapeLiteral: (value: string) => `'${value.replaceAll("'", "''")}'`,
    release() {
      return undefined;
    },
  };
  const pool = { connect: () => Promise.resolve(client) } as unknown as Pool;
  return { pool, sent };
}

const WORKSPACE = 'ws_a';

describe('tenantScopedPool', () => {
  it('runs a standalone statement in a transaction of its own that carries the workspace', async () => {
    const { pool, sent } = recordingPool();

    await withWorkspaceScope(WORKSPACE, () => tenantScopedPool(pool).query('SELECT 1'));

    expect(sent).toHaveLength(3);
    expect(sent[0]).toMatch(/^BEGIN; SELECT set_config\('app\.workspace_id', 'ws_a', true\)$/);
    expect(sent.slice(1)).toEqual(['SELECT 1', 'COMMIT']);
  });

  it.each([
    ['a block comment', '/* unit of work */ BEGIN'],
    ['a line comment', '-- unit of work\nBEGIN'],
    ['both, and lower case', '  -- a\n/* b */\n  start transaction'],
  ])('keeps the transaction of a caller who opens it after %s', async (_label, open) => {
    const { pool, sent } = recordingPool();

    await withWorkspaceScope(WORKSPACE, async () => {
      const client = await tenantScopedPool(pool).connect();
      await client.query(open);
      await client.query('INSERT INTO t VALUES (1)');
      await client.query('INSERT INTO t VALUES (2)');
      await client.query('/* done */ COMMIT');
      client.release();
    });

    // One transaction, the caller's: had the opening not been recognised, each insert
    // would have been committed alone and the caller's atomicity lost without an error.
    expect(sent).toEqual([
      open,
      'SELECT set_config($1, $2, true)',
      'INSERT INTO t VALUES (1)',
      'INSERT INTO t VALUES (2)',
      '/* done */ COMMIT',
    ]);
  });

  it('wraps a statement again once the caller has committed after a comment', async () => {
    const { pool, sent } = recordingPool();

    await withWorkspaceScope(WORKSPACE, async () => {
      const client = await tenantScopedPool(pool).connect();
      await client.query('BEGIN');
      await client.query('-- done\nCOMMIT');
      await client.query('SELECT 1');
      client.release();
    });

    expect(sent.slice(-3)).toEqual([
      expect.stringMatching(/^BEGIN; SELECT set_config/),
      'SELECT 1',
      'COMMIT',
    ]);
  });

  it('refuses a cursor or a stream outside a transaction, which it could not scope', async () => {
    const { pool, sent } = recordingPool();
    // What pg-cursor and pg-query-stream hand to client.query: an object with `submit`,
    // which also carries the statement in `text`.
    const submittable = { text: 'SELECT * FROM spans', submit: () => undefined };

    await withWorkspaceScope(WORKSPACE, async () => {
      const client = await tenantScopedPool(pool).connect();
      const run = client.query.bind(client) as unknown as (q: unknown) => Promise<unknown>;
      await expect(run(submittable)).rejects.toBeInstanceOf(WorkspaceScopeError);
      client.release();
    });

    expect(sent).toEqual([]);
  });
});

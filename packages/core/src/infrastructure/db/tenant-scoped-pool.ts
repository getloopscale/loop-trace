/**
 * Tenant-scoped pool — where the request's workspace meets the connection.
 *
 * Wraps a `pg.Pool` so that every statement of a connection it hands out runs in
 * a transaction where `app.workspace_id` is set from the ambient scope. The
 * fail-closed RLS policies installed by migration 0033 read that setting, so a
 * statement can only touch rows belonging to the workspace the request was
 * authenticated for.
 *
 * WHY A WRAPPER AND NOT A CHANGED CALL SITE. Tenant-scoped statements are spread
 * across every repository in this package. Threading a
 * workspace argument through all of them would put the guarantee back where it
 * already failed once: on the discipline of remembering, in every file, forever.
 * The wrapper moves it to the one place a statement cannot avoid — acquiring a
 * connection. Data-access code keeps receiving "a Pool" and does not change.
 *
 * ORDER OF DEFENCE, weakest to strongest:
 *   1. the `workspace_id = $n` predicates the code already writes
 *   2. this wrapper, which sets the context in every transaction
 *   3. the database policies, which admit nothing without that context
 *
 * Each layer is independent. Any one of them alone would have prevented the
 * 2026-08-14 exposure; the code shipped with only the first.
 *
 * @see workspace-scope.ts       — how the context is bound per request
 * @see migrations/0033_rls_fail_closed.sql — the policies being satisfied
 */
import type { Pool, PoolClient, QueryResult } from 'pg';

import {
  currentScope,
  isCrossWorkspace,
  requireScopeValue,
  WorkspaceScopeError,
} from './workspace-scope.js';

/** The GUC the policies read. Must match the migration. */
const SCOPE_SETTING = 'app.workspace_id';

/** Opens a transaction: `BEGIN` or `START TRANSACTION`, with or without options. */
const OPENS_TRANSACTION = /^(begin|start\s+transaction)\b/i;
/** Ends one. `ROLLBACK TO SAVEPOINT` keeps the transaction open and is excluded. */
const ENDS_TRANSACTION = /^(commit|end|abort|rollback(?!\s+to\b))\b/i;

/**
 * Whitespace and comments a statement may start with. A caller that writes
 * a comment before BEGIN must still be seen opening a transaction: unseen,
 * each of its statements would be committed alone and its atomicity lost
 * without an error.
 */
const LEADING_NOISE = /^(\s+|--[^\n]*(\n|$)|\/\*[\s\S]*?\*\/)+/;

/** The statement from its first keyword on. */
function firstKeywordOn(text: string): string {
  return text.replace(LEADING_NOISE, '');
}

/** What pg-cursor and pg-query-stream pass to `query`: they run themselves. */
function isSubmittable(first: unknown): boolean {
  return (
    typeof first === 'object' &&
    first !== null &&
    'submit' in first &&
    typeof first.submit === 'function'
  );
}

type AnyQuery = (...args: readonly unknown[]) => Promise<QueryResult>;

/** The SQL text of a `client.query` call, in its string and its config-object forms. */
function statementText(first: unknown): string | undefined {
  if (typeof first === 'string') return first;
  if (typeof first === 'object' && first !== null && 'text' in first) {
    const text: unknown = first.text;
    return typeof text === 'string' ? text : undefined;
  }
  return undefined;
}

/**
 * Makes every statement of a checked-out connection run in a transaction that carries
 * the workspace, set with `set_config(..., true)`: PostgreSQL discards the value at
 * COMMIT or ROLLBACK, so it never outlives the statements it was set for.
 *
 * WHY A TRANSACTION AND NOT THE SESSION. A session setting belongs to the server
 * connection. Behind a pooler in transaction mode a client's next statement can run on
 * another server connection, where the setting was never made or where another request
 * left its own. Measured against PgBouncer with two server connections: 47 of 200
 * interleaved requests read the other workspace's rows. A transaction is the one unit
 * such a pooler keeps on a single server connection.
 *
 * Two shapes of caller, both served:
 *   - a statement outside a transaction gets one of its own: BEGIN and the setting in
 *     one round trip, the statement, COMMIT (ROLLBACK when it fails);
 *   - a caller that opens its own transaction keeps it: the setting is made right
 *     after its BEGIN, and its COMMIT or ROLLBACK ends it as usual.
 *
 * Calls are serialized per connection. node-postgres queues statements sent without
 * awaiting the previous one, and the bookkeeping here has to see them in that order.
 */
function carryScopeInTransactions(client: PoolClient, workspaceId: string): PoolClient {
  const send = client.query.bind(client) as AnyQuery;
  const openScoped = `BEGIN; SELECT set_config(${client.escapeLiteral(SCOPE_SETTING)}, ${client.escapeLiteral(workspaceId)}, true)`;
  let inCallerTransaction = false;
  let tail: Promise<unknown> = Promise.resolve();

  const run = async (args: readonly unknown[]): Promise<QueryResult> => {
    const raw = isSubmittable(args[0]) ? undefined : statementText(args[0]);
    const text = raw === undefined ? undefined : firstKeywordOn(raw);
    if (text === undefined || typeof args[args.length - 1] === 'function') {
      // A cursor, a stream or the callback form: nothing here can wrap those in a
      // transaction, and letting one through would run it with no workspace at all.
      if (!inCallerTransaction) {
        throw new WorkspaceScopeError(
          'a tenant-scoped connection only runs cursors, streams and callback-style ' +
            'queries inside an explicit transaction: open one with BEGIN first.',
        );
      }
      return send(...args);
    }

    if (inCallerTransaction) {
      if (!ENDS_TRANSACTION.test(text)) return send(...args);
      try {
        return await send(...args);
      } finally {
        // Whatever the outcome, the server is no longer in that transaction, or the
        // connection is broken and will not be reused.
        inCallerTransaction = false;
      }
    }

    if (OPENS_TRANSACTION.test(text)) {
      const opened = await send(...args);
      try {
        await send({
          text: `SELECT set_config($1, $2, true)`,
          values: [SCOPE_SETTING, workspaceId],
        });
      } catch (err) {
        await send('ROLLBACK').catch(() => undefined);
        throw err;
      }
      inCallerTransaction = true;
      return opened;
    }

    await send(openScoped);
    try {
      const result = await send(...args);
      await send('COMMIT');
      return result;
    } catch (err) {
      // The statement's own error is the one the caller needs; a failed ROLLBACK means
      // the connection is gone, which the next statement reports by itself.
      await send('ROLLBACK').catch(() => undefined);
      throw err;
    }
  };

  const scopedQuery = (...args: readonly unknown[]): Promise<QueryResult> => {
    const result = tail.then(() => run(args));
    tail = result.catch(() => undefined);
    return result;
  };
  (client as { query: unknown }).query = scopedQuery;

  const originalRelease = client.release.bind(client);
  let released = false;
  client.release = (err?: Error | boolean) => {
    if (released) return;
    released = true;
    // node-postgres hands the same client object out again: the next checkout must
    // start from the prototype's `query`, not from this request's wrapper.
    delete (client as { query?: unknown }).query;

    if (err !== undefined && err !== false) {
      originalRelease(err === true ? true : err);
      return;
    }
    void tail.then(() => {
      if (!inCallerTransaction) {
        originalRelease();
        return;
      }
      // Released with a transaction still open. Left alone, the next borrower would
      // run inside it, under this request's workspace.
      send('ROLLBACK').then(
        () => originalRelease(),
        (rollbackErr: Error) => originalRelease(rollbackErr),
      );
    });
  };

  return client;
}

/** Acquires a connection whose statements carry the ambient workspace. */
async function scopedConnect(pool: Pool): Promise<PoolClient> {
  // Resolved before a connection is taken: a statement with no scope is refused
  // without reaching the database.
  const workspaceId = requireScopeValue('pool.connect()');
  const client = await pool.connect();
  return carryScopeInTransactions(client, workspaceId);
}

/**
 * Wraps `pool` so every connection carries the ambient workspace context.
 *
 * Throws `WorkspaceScopeError` when used outside a scope — see
 * `workspace-scope.ts` for why that is an exception rather than a fallback.
 */
export function tenantScopedPool(pool: Pool): Pool {
  const handler: ProxyHandler<Pool> = {
    get(target, prop, receiver) {
      if (prop === 'connect') {
        return () => scopedConnect(target);
      }

      if (prop === 'query') {
        // Route through the scoped connect() so the statement runs in a
        // transaction that carries the workspace: pool.query() would otherwise
        // borrow an arbitrary connection with no context at all.
        // `Pool['query']` is overloaded (promise form and legacy callback form),
        // so forwarding its parameter tuple verbatim resolves to the callback
        // overload — whose return is void, not a promise. Narrowing to the
        // promise form is what makes the release-in-finally correct.
        const scopedQuery = (...args: readonly unknown[]) =>
          scopedConnect(target).then(async (client) => {
            const run = client.query.bind(client) as (
              ...a: readonly unknown[]
            ) => Promise<QueryResult>;
            try {
              return await run(...args);
            } finally {
              client.release();
            }
          });
        return scopedQuery;
      }

      return Reflect.get(target, prop, receiver) as unknown;
    },
  };

  return new Proxy(pool, handler);
}

/**
 * Describes the active scope for logs and error messages.
 *
 * Never returns the workspace id itself: this string reaches logs, and a tenant
 * identifier in a shared log stream is the kind of leak that is trivial to add
 * and awkward to walk back.
 */
export function describeScope(): string {
  const scope = currentScope();
  if (!scope) return 'no scope';
  return isCrossWorkspace(scope) ? `cross-workspace (${scope.reason})` : 'workspace-scoped';
}

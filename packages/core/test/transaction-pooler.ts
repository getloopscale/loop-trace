import { execFileSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { createServer } from 'node:net';

import pg from 'pg';

/**
 * A real PgBouncer in transaction mode in front of the integration database.
 *
 * In transaction mode the server connection goes back to the pool at each COMMIT, so two
 * statements a client sends outside a transaction can run on two different server
 * connections. That is the property the tenant scope has to survive, and nothing short of
 * the real pooler reproduces it: a stub would encode what we believe PgBouncer does.
 *
 * The container shares the host network, so it reaches the database at the address the
 * tests use, whatever port that is.
 */

/** PgBouncer 1.26.1, pinned by digest so the pooler under test does not drift. */
const PGBOUNCER_IMAGE =
  'edoburu/pgbouncer@sha256:8638aa563607256d3c7440437534195f1066a92b68015d89ae9d6b935b444a6d';

/** Few server connections on purpose: many clients must share them. */
export const POOLER_SERVER_CONNECTIONS = 2;

export interface TransactionPooler {
  /** Connection string of the pooler, for the role it was started with. */
  readonly uri: string;
  stop(): void;
}

function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const server = createServer();
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const address = server.address();
      server.close(() => {
        if (address === null || typeof address === 'string') {
          reject(new Error('could not reserve a local port for PgBouncer'));
        } else {
          resolve(address.port);
        }
      });
    });
  });
}

async function waitUntilAccepting(uri: string, container: string): Promise<void> {
  const deadline = Date.now() + 30_000;
  let lastError: unknown;
  while (Date.now() < deadline) {
    const client = new pg.Client({ connectionString: uri, connectionTimeoutMillis: 2_000 });
    try {
      await client.connect();
      await client.query('SELECT 1');
      await client.end();
      return;
    } catch (err) {
      lastError = err;
      await client.end().catch(() => undefined);
      await new Promise((resolve) => setTimeout(resolve, 250));
    }
  }
  let logs = '';
  try {
    logs = execFileSync('docker', ['logs', '--tail', '20', container], { encoding: 'utf8', stdio: 'pipe' });
  } catch {
    logs = '(container logs unavailable)';
  }
  throw new Error(
    `PgBouncer did not accept connections within 30s: ${String(lastError)}\n${logs}`,
  );
}

const CONTAINER_PREFIX = 'looptrace-test-pgbouncer-';

/** Longer than any run of this suite, so a pooler this old belongs to no live test. */
const ORPHAN_AGE_MS = 30 * 60_000;

/**
 * Removes poolers a killed run left behind. The container is a sibling of the test
 * process on the Docker host, not its child: when a CI job is cancelled no cleanup of
 * ours runs, and `--rm` only acts when the container stops. Recent ones are left alone,
 * they may belong to a run in progress on the same host.
 */
function removeOrphanedPoolers(): void {
  let listing: string;
  try {
    listing = execFileSync(
      'docker',
      ['ps', '--all', '--filter', `name=${CONTAINER_PREFIX}`, '--format', '{{.Names}}'],
      { encoding: 'utf8', stdio: 'pipe' },
    );
  } catch {
    // No Docker: starting the pooler below reports it with the reason.
    return;
  }
  for (const name of listing.split('\n').filter((line) => line.startsWith(CONTAINER_PREFIX))) {
    try {
      const created = execFileSync('docker', ['inspect', '--format', '{{.Created}}', name], {
        encoding: 'utf8',
        stdio: 'pipe',
      });
      if (Date.now() - Date.parse(created.trim()) > ORPHAN_AGE_MS) {
        execFileSync('docker', ['rm', '--force', name], { stdio: 'pipe' });
      }
    } catch {
      // Removed by its own run between the listing and here.
    }
  }
}

/**
 * Starts PgBouncer for one role of the database behind `databaseUri`.
 *
 * Throws when Docker cannot start the container: a suite that proves isolation behind a
 * pooler must not turn green because the pooler was never there.
 */
export async function startTransactionPooler(
  databaseUri: string,
  role: string,
  password: string,
): Promise<TransactionPooler> {
  removeOrphanedPoolers();
  const database = new URL(databaseUri);
  const port = await freePort();
  const container = `${CONTAINER_PREFIX}${randomBytes(4).toString('hex')}`;
  const databaseName = database.pathname.replace(/^\//, '') || 'postgres';

  try {
    execFileSync(
      'docker',
      [
        'run', '--detach', '--rm', '--name', container, '--network', 'host',
        '--env', `DB_HOST=${database.hostname}`,
        '--env', `DB_PORT=${database.port || '5432'}`,
        '--env', `DB_NAME=${databaseName}`,
        '--env', `DB_USER=${role}`,
        '--env', `DB_PASSWORD=${password}`,
        '--env', 'AUTH_TYPE=scram-sha-256',
        '--env', 'POOL_MODE=transaction',
        '--env', `DEFAULT_POOL_SIZE=${POOLER_SERVER_CONNECTIONS}`,
        '--env', 'MAX_CLIENT_CONN=200',
        '--env', 'LISTEN_ADDR=127.0.0.1',
        '--env', `LISTEN_PORT=${port}`,
        PGBOUNCER_IMAGE,
      ],
      { stdio: 'pipe' },
    );
  } catch (err) {
    throw new Error(
      `could not start PgBouncer with Docker (${PGBOUNCER_IMAGE}): ${String(err)}. ` +
        'This suite needs a Docker daemon the test process can reach.',
    );
  }

  const stop = (): void => {
    try {
      execFileSync('docker', ['rm', '--force', container], { stdio: 'pipe' });
    } catch {
      // Already gone: `--rm` removes it when the process exits.
    }
  };

  const uri = `postgres://${encodeURIComponent(role)}:${encodeURIComponent(password)}@127.0.0.1:${port}/${databaseName}`;
  try {
    await waitUntilAccepting(uri, container);
  } catch (err) {
    stop();
    throw err;
  }
  return { uri, stop };
}

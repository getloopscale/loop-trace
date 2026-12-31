/**
 * A database set up the way production migrates it, for the tests of data migrations (#136).
 *
 * In production the server migrates at boot as the owner of the tables, a role that is neither
 * superuser nor `BYPASSRLS`, and `traces` and `spans` carry `FORCE ROW LEVEL SECURITY` (0033). With
 * no `app.workspace_id` set that owner sees no row, so a migration that updates rows matches none
 * and is still recorded as applied. A test that migrates as the superuser of the test server never
 * sees that. Every test of a data migration migrates through {@link ProductionOwnerDatabase.migrate}
 * and seeds and reads through `admin`.
 */
import { cpSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { drizzle } from "drizzle-orm/node-postgres";
import { migrate } from "drizzle-orm/node-postgres/migrator";
import pg from "pg";

export const MIGRATIONS_FOLDER = fileURLToPath(new URL("./migrations", import.meta.url));

export interface ProductionOwnerDatabase {
  /** Connected as the owner: no superuser, no `BYPASSRLS`, the role production migrates as. */
  readonly owner: pg.Pool;
  /** Connected as the superuser of the test server, on the same database: seeds and reads every row. */
  readonly admin: pg.Pool;
  /** Applies the migrations of `folder` (every migration by default) as the owner. */
  migrate(folder?: string): Promise<void>;
}

type Cleanup = () => Promise<void>;

async function withClient<T>(uri: string, fn: (client: pg.Client) => Promise<T>): Promise<T> {
  const client = new pg.Client({ connectionString: uri });
  await client.connect();
  try {
    return await fn(client);
  } finally {
    await client.end();
  }
}

/**
 * Creates a role and a database it owns on the server of `adminUri`, which must be a superuser's.
 * The role and the database are dropped by the cleanup pushed onto `cleanups`.
 */
export async function productionOwnerDatabase(adminUri: string, cleanups: Cleanup[]): Promise<ProductionOwnerDatabase> {
  const id = `${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 8)}`;
  const role = `looptrace_owner_${id}`;
  const database = `looptrace_rls_${id}`;
  const password = `pw_${id}`;
  await withClient(adminUri, async (c) => {
    await c.query(
      `CREATE ROLE "${role}" LOGIN NOSUPERUSER NOBYPASSRLS NOCREATEDB NOCREATEROLE PASSWORD '${password}'`,
    );
    await c.query(`CREATE DATABASE "${database}" OWNER "${role}"`);
  });

  const ownerUrl = new URL(adminUri);
  ownerUrl.pathname = `/${database}`;
  ownerUrl.username = role;
  ownerUrl.password = password;
  const adminUrl = new URL(adminUri);
  adminUrl.pathname = `/${database}`;

  const owner = new pg.Pool({ connectionString: ownerUrl.toString() });
  const admin = new pg.Pool({ connectionString: adminUrl.toString() });
  cleanups.push(async () => {
    await owner.end();
    await admin.end();
    await withClient(adminUri, async (c) => {
      await c.query(`DROP DATABASE IF EXISTS "${database}" WITH (FORCE)`);
      await c.query(`DROP ROLE IF EXISTS "${role}"`);
    });
  });

  return {
    owner,
    admin,
    migrate: (folder = MIGRATIONS_FOLDER) => migrate(drizzle(owner), { migrationsFolder: folder }),
  };
}

/** A copy of the migrations whose journal keeps its first `keep(at)` entries, `at` being the index of `tag`. */
function journalCopy(tag: string, cleanups: Cleanup[], keep: (at: number) => number): { folder: string; count: number } {
  const dir = mkdtempSync(join(tmpdir(), "looptrace-migrations-"));
  cleanups.push(async () => rmSync(dir, { recursive: true, force: true }));
  cpSync(MIGRATIONS_FOLDER, dir, { recursive: true });
  const journalPath = join(dir, "meta", "_journal.json");
  const journal = JSON.parse(readFileSync(journalPath, "utf8")) as { entries: Array<{ tag: string }> };
  const at = journal.entries.findIndex((e) => e.tag === tag);
  if (at === -1) throw new Error(`${tag} is not in the migrations journal`);
  journal.entries = journal.entries.slice(0, keep(at));
  writeFileSync(journalPath, JSON.stringify(journal));
  return { folder: dir, count: journal.entries.length };
}

/** A copy of the migrations whose journal stops before `tag`, removed by the pushed cleanup. */
export function migrationsBefore(tag: string, cleanups: Cleanup[]): string {
  return journalCopy(tag, cleanups, (at) => at).folder;
}

/**
 * A copy of the migrations whose journal ends with `tag`, removed by the pushed cleanup, and how many
 * migrations it holds: what a test needs to replay one migration that later ones followed.
 */
export function migrationsThrough(tag: string, cleanups: Cleanup[]): { folder: string; count: number } {
  return journalCopy(tag, cleanups, (at) => at + 1);
}

import { cpSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import { drizzle } from "drizzle-orm/node-postgres";
import { migrate } from "drizzle-orm/node-postgres/migrator";
import pg from "pg";

/**
 * Since #119 a webhook reaches only a host its workspace allowed. A monitor saved before must keep
 * delivering, so migrating allows, for each workspace, the host of every webhook its monitors
 * already send to, and nothing for another workspace.
 */

const PG_URI = process.env["LOOPTRACE_PG_URI"];
const MIGRATIONS = fileURLToPath(new URL("./migrations", import.meta.url));
const HOSTS_MIGRATION = "0051_webhook_hosts";
const suite = PG_URI ? describe : describe.skip;

const cleanups: Array<() => Promise<void>> = [];

afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

async function admin<T>(fn: (client: pg.Client) => Promise<T>): Promise<T> {
  const client = new pg.Client({ connectionString: PG_URI as string });
  await client.connect();
  try {
    return await fn(client);
  } finally {
    await client.end();
  }
}

async function isolatedDatabase(): Promise<pg.Pool> {
  const name = `webhook_hosts_${Date.now().toString(36)}`;
  await admin((c) => c.query(`CREATE DATABASE "${name}"`));
  const url = new URL(PG_URI as string);
  url.pathname = `/${name}`;
  const pool = new pg.Pool({ connectionString: url.toString() });
  cleanups.push(async () => {
    await pool.end();
    await admin((c) => c.query(`DROP DATABASE IF EXISTS "${name}" WITH (FORCE)`));
  });
  return pool;
}

/** A copy of the migrations whose journal ends before or after the hosts migration. */
function migrationsUpTo(includeHosts: boolean): string {
  const dir = mkdtempSync(join(tmpdir(), "looptrace-migrations-"));
  cleanups.push(async () => rmSync(dir, { recursive: true, force: true }));
  cpSync(MIGRATIONS, dir, { recursive: true });
  const journalPath = join(dir, "meta", "_journal.json");
  const journal = JSON.parse(readFileSync(journalPath, "utf8")) as { entries: Array<{ tag: string }> };
  const at = journal.entries.findIndex((e) => e.tag === HOSTS_MIGRATION);
  if (at === -1) throw new Error(`${HOSTS_MIGRATION} is not in the migrations journal`);
  journal.entries = journal.entries.slice(0, includeHosts ? at + 1 : at);
  writeFileSync(journalPath, JSON.stringify(journal));
  return dir;
}

suite("migration: webhook hosts of existing monitors", () => {
  it("allows each workspace the hosts its monitors already send to", async () => {
    const pool = await isolatedDatabase();
    await migrate(drizzle(pool), { migrationsFolder: migrationsUpTo(false) });
    await pool.query(`
      INSERT INTO monitors (workspace_id, evaluator_id, operator, label_value, webhook_url) VALUES
        ('ws-a', gen_random_uuid(), 'label_eq', 'a', 'https://Hooks.Example.com/hook?x=1'),
        ('ws-a', gen_random_uuid(), 'label_eq', 'b', 'https://hooks.example.com:8443/other'),
        ('ws-a', gen_random_uuid(), 'label_eq', 'c', 'https://user:pw@second.example.com#f'),
        ('ws-a', gen_random_uuid(), 'label_eq', 'd', NULL),
        ('ws-b', gen_random_uuid(), 'label_eq', 'e', 'http://[2606:4700:4700::1111]:9000/hook'),
        ('ws-b', gen_random_uuid(), 'label_eq', 'f', 'http://127.0.0.1:9000/hook');
    `);
    await migrate(drizzle(pool), { migrationsFolder: migrationsUpTo(true) });

    const { rows } = await pool.query<{ workspace_id: string; host: string }>(
      "SELECT workspace_id, host FROM webhook_hosts ORDER BY workspace_id, host",
    );
    expect(rows).toEqual([
      { workspace_id: "ws-a", host: "hooks.example.com" },
      { workspace_id: "ws-a", host: "second.example.com" },
      { workspace_id: "ws-b", host: "127.0.0.1" },
      { workspace_id: "ws-b", host: "2606:4700:4700::1111" },
    ]);
  });
});

/**
 * The cross-workspace policies of `looptrace_worker`, restored on a database that lacks them.
 *
 * Migrations 0033 and 0035, and each partition of `spans` created later, give every table
 * with a workspace isolation policy a second policy, `<table>_worker_cross_workspace`, that
 * lets `looptrace_worker` see every workspace. They create it only when the role exists at
 * that moment. A platform that creates the role after looptrace first migrated (the role
 * can be added to a running database, or created by an operator that reconciles after the
 * service started) is left without the policies for good, and retention as the worker sees
 * one workspace or none (#18).
 *
 * The server runs this at boot, after the migrations and as the owner of the tables. It adds
 * only the policy the migrations would have added: one per isolation policy, named after it.
 */
import type pg from "pg";

import type { Queryable } from "../../domain/evaluation/eval-job-claim.js";

import { SPAN_PARTITIONS_LOCK_KEY } from "./span-partitions.js";

const WORKER_ROLE = "looptrace_worker";

/** Isolation policies whose table has no worker policy of the same prefix yet. */
const MISSING_WORKER_POLICIES_SQL = `
  SELECT quote_ident(n.nspname) || '.' || quote_ident(c.relname) AS table_name,
         regexp_replace(p.polname, '_(workspace|self)_isolation$', '') || '_worker_cross_workspace' AS policy
    FROM pg_policy p
    JOIN pg_class c ON c.oid = p.polrelid
    JOIN pg_namespace n ON n.oid = c.relnamespace
   WHERE n.nspname = 'public'
     AND p.polname ~ '_(workspace|self)_isolation$'
     AND NOT EXISTS (
       SELECT 1 FROM pg_policy w
        WHERE w.polrelid = p.polrelid
          AND w.polname = regexp_replace(p.polname, '_(workspace|self)_isolation$', '') || '_worker_cross_workspace'
     )
   ORDER BY 1`;

/**
 * Creates the missing `looptrace_worker` policies and returns the `table.policy` names it
 * created. Does nothing when the role does not exist. Safe with several servers on one
 * database: the lock partitions are created under serializes them.
 */
export async function ensureWorkerPolicies(pool: pg.Pool): Promise<string[]> {
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    await client.query("SELECT pg_advisory_xact_lock(hashtext($1))", [SPAN_PARTITIONS_LOCK_KEY]);
    const role = await client.query("SELECT 1 FROM pg_roles WHERE rolname = $1", [WORKER_ROLE]);
    if (role.rowCount !== 1) {
      await client.query("COMMIT");
      return [];
    }
    const missing = await client.query<{ table_name: string; policy: string }>(MISSING_WORKER_POLICIES_SQL);
    for (const { table_name, policy } of missing.rows) {
      // table_name is quoted by the query above.
      await client.query(
        `CREATE POLICY ${client.escapeIdentifier(policy)} ON ${table_name}
           TO ${WORKER_ROLE} USING (true) WITH CHECK (true)`,
      );
    }
    await client.query("COMMIT");
    return missing.rows.map((r) => `${r.table_name}.${r.policy}`);
  } catch (err) {
    await client.query("ROLLBACK").catch(() => {
      // The connection is already broken; the release below discards it and the
      // original error is the one worth reporting.
    });
    throw err;
  } finally {
    client.release();
  }
}

/**
 * Whether this connection sees the rows of every workspace in each of `tables`: true for a
 * role that row security does not confine, or one a `USING (true)` policy names (the
 * `looptrace_worker` policies). Work that spans workspaces checks this before it starts,
 * because on a confined connection it would read nothing and report nothing.
 */
export async function seesEveryWorkspace(q: Queryable, tables: readonly string[]): Promise<boolean> {
  const res = await q.query(
    `SELECT bool_and(NOT row_security_active(t) OR EXISTS (
              SELECT 1 FROM pg_policy p
               WHERE p.polrelid = t
                 AND p.polcmd = '*'
                 AND pg_get_expr(p.polqual, p.polrelid) = 'true'
                 AND EXISTS (
                   SELECT 1 FROM unnest(p.polroles) r
                    WHERE r = 0 OR pg_has_role(current_user, r, 'MEMBER')
                 )
            )) AS sees_all
       FROM unnest($1::regclass[]) AS t`,
    [tables],
  );
  return res.rows[0]?.["sees_all"] === true;
}

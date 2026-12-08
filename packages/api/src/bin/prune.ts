import { pathToFileURL } from "node:url";

import { parseRetentionConfig } from "@looptrace/core";
import { createSpanRepository } from "@looptrace/core/infra";

import { runPrune } from "../server/retention-run.js";

/**
 * CLI entry (`pnpm db:prune`): read config, run ONE prune, log structured stats
 * (Rule 8 — a destructive op is visible). Fails loud (exit 1) on a missing
 * connection string or when retention is not explicitly enabled — a manual prune
 * never guesses a window. Exported for testing the fail-loud paths.
 */
export async function main(): Promise<void> {
  // Retention spans every workspace. Where row level security confines the owner, the
  // prune connects as looptrace_worker, the role migration 0033 lets see every workspace (#18).
  const uri = process.env["LOOPTRACE_WORKER_PG_URI"] || process.env["LOOPTRACE_PG_URI"];
  if (!uri) {
    console.error(JSON.stringify({ level: "error", msg: "LOOPTRACE_PG_URI is required" }));
    process.exit(1);
    return;
  }
  const config = parseRetentionConfig(process.env);
  if (config.warning) {
    console.error(JSON.stringify({ level: "warn", msg: config.warning }));
  }
  if (config.retentionDays == null) {
    console.error(
      JSON.stringify({
        level: "error",
        msg: "set LOOPTRACE_RETENTION_DAYS to a positive integer to prune",
      }),
    );
    process.exit(1);
    return;
  }
  const { repo, pool } = createSpanRepository(uri);
  try {
    const stats = await runPrune(repo, config, new Date());
    if (stats) console.error(JSON.stringify({ level: "info", msg: "pruned", ...stats }));
  } finally {
    await pool.end();
  }
}

const invokedAsEntry =
  process.argv[1] !== undefined &&
  import.meta.url === pathToFileURL(process.argv[1]).href;
if (invokedAsEntry) void main();

/**
 * Admin key lifecycle — `POST/GET/DELETE /v1/admin/keys[*]` (M22). The admin
 * surface the loopzero-cloud gateway (Model B broker) mints per-tenant keys against.
 * Ported from the reference `loopmem` (`handlers/admin-keys.ts`), focused on
 * the security-critical core: mint / list / revoke with anti-escalation. (Key
 * rotation = revoke + mint via these endpoints; a dedicated rotate route is not
 * shipped in M22 — YAGNI until a caller needs atomic rotate-in-place.)
 *
 * Key format `looptrace_live_` + 32 random bytes (base64url); stored ONLY as a SHA-256
 * hash (the raw secret is returned ONCE on mint, never persisted). Gated upstream
 * by `requireScope('observability:admin')` (a `observability:platform-admin` key satisfies it via the
 * scope hierarchy). Anti-escalation (the CWE-441 mint guard):
 *   - minting `observability:platform-admin` requires the caller to already hold it (403);
 *   - targeting another workspace requires the caller to hold `observability:platform-admin` (403);
 *   - an `observability:mint-write` caller passes the mint gate only, and mints exactly
 *     `observability:write` with an `expires_at` at most 24 hours away, in any workspace.
 */
import { createHash, randomBytes } from "node:crypto";

import type { Context } from "hono";

import { scopeSatisfies } from "../auth/scope-hierarchy.js";
import { constantTimeEqual } from "../auth/scope-verifier.js";
import type { AuthPool } from "../auth/api-key-verifier.js";

const PREFIX = "looptrace_live_";
// The masked form shown in lists is the product prefix plus this many characters of the random
// part. Derived from PREFIX so a longer prefix cannot swallow the random part.
const MASKED_RANDOM_CHARS = 2;
const VALID_SCOPES = new Set([
  "observability:read",
  "observability:write",
  "observability:delete",
  "observability:admin",
  "observability:platform-admin",
  "observability:mint-write",
]);
/**
 * Scopes a key may only be minted with by a caller that holds the scope named here. A
 * `mint-write` key mints write keys in every workspace, so only a platform admin hands it out.
 */
const PRIVILEGED_MINT_SCOPES = new Map<string, string>([
  ["observability:platform-admin", "observability:platform-admin"],
  ["observability:mint-write", "observability:platform-admin"],
]);
/**
 * `observability:mint-write` lets a multi-tenant service export each tenant's spans into that
 * tenant's workspace. Its holder may mint exactly `observability:write`, in any workspace, with
 * an `expires_at` no further than this away. It cannot list or revoke keys (the admin gate
 * refuses it) and it carries no data scope.
 */
const MINT_WRITE_SCOPE = "observability:mint-write";
export const MINT_WRITE_MAX_LIFETIME_MS = 24 * 60 * 60 * 1000;
const WORKSPACE_RE = /^[A-Za-z0-9_-]{1,64}$/;
const ID_RE = /^apk-[0-9a-f]{16}$/;
/** Strict ISO-8601 datetime: date + T + time, optional fractional seconds, Z or ±hh:mm offset. */
const ISO_DATETIME_RE =
  /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d+)?(Z|[+-]\d{2}:\d{2})$/;

interface CallerCtx {
  workspaceId: string;
  scopes: readonly string[];
}

/** Resolve the caller's workspace + scopes from its bearer token hash, or the bootstrap implicit platform-admin. */
async function resolveCaller(
  c: Context,
  pool: AuthPool,
  bootstrapToken: string | undefined,
): Promise<CallerCtx | null> {
  const header = c.req.header("authorization") ?? c.req.header("Authorization");
  const m = header?.match(/^Bearer\s+(.+)$/i);
  const token = m?.[1];
  if (token === undefined) return null;
  if (
    bootstrapToken !== undefined &&
    bootstrapToken.trim().length > 0 &&
    // Constant-time compare (F-sec-6): a `===` on the bootstrap secret leaks its
    // length/prefix via timing. Reuses the scope-verifier helper (length-guarded).
    constantTimeEqual(token, bootstrapToken)
  ) {
    // Bootstrap token: implicit platform-admin in the default workspace.
    return { workspaceId: "default", scopes: ["observability:platform-admin"] };
  }
  const hash = createHash("sha256").update(token).digest("hex");
  const { rows } = await pool.query<{ workspace_id: string; scopes: unknown }>(
    `SELECT workspace_id, scopes FROM looptrace_api_keys
      WHERE key_hash = $1 AND revoked_at IS NULL
        AND (expires_at IS NULL OR expires_at > NOW()) AND tenant_id = 'self' LIMIT 1`,
    [hash],
  );
  const row = rows[0];
  if (row === undefined) return null;
  const raw: unknown =
    typeof row.scopes === "string" ? JSON.parse(row.scopes) : row.scopes;
  const scopes = Array.isArray(raw)
    ? raw.filter((s): s is string => typeof s === "string")
    : [];
  return { workspaceId: row.workspace_id, scopes };
}

export function newKey(): { secret: string; hash: string; prefix: string } {
  const secret = PREFIX + randomBytes(32).toString("base64url");
  const hash = createHash("sha256").update(secret).digest("hex");
  return { secret, hash, prefix: secret.slice(0, PREFIX.length + MASKED_RANDOM_CHARS) };
}
function newId(): string {
  return `apk-${randomBytes(8).toString("hex")}`;
}

/**
 * The workspace a key route acts on: the caller's own, or the one it names. Naming another
 * workspace requires `observability:platform-admin` (anti-escalation guard #2). Mint, list and
 * revoke share it, so the caller that may mint a key in a workspace may also list and revoke
 * it there (#21). Returns the error response when the request is refused.
 */
function targetWorkspace(c: Context, caller: CallerCtx, requested: unknown): string | Response {
  if (requested === undefined) return caller.workspaceId;
  if (typeof requested !== "string" || !WORKSPACE_RE.test(requested)) {
    return c.json({ code: "INVALID_WORKSPACE", message: "workspace_id must match [A-Za-z0-9_-]{1,64}" }, 400);
  }
  if (requested !== caller.workspaceId && !scopeSatisfies(caller.scopes, "observability:platform-admin")) {
    return c.json(
      { code: "INSUFFICIENT_SCOPE_FOR_TARGET", message: "targeting another workspace requires observability:platform-admin" },
      403,
    );
  }
  return requested;
}

/** The workspace a `mint-write` caller mints into: the one it names, or its own. Any workspace is allowed. */
function mintWriteTarget(c: Context, caller: CallerCtx, requested: unknown): string | Response {
  if (requested === undefined) return caller.workspaceId;
  if (typeof requested !== "string" || !WORKSPACE_RE.test(requested)) {
    return c.json({ code: "INVALID_WORKSPACE", message: "workspace_id must match [A-Za-z0-9_-]{1,64}" }, 400);
  }
  return requested;
}

/** POST /v1/admin/keys — mint a per-tenant key (anti-escalation enforced). */
export async function createKeyHandler(
  c: Context,
  pool: AuthPool,
  bootstrapToken: string | undefined,
): Promise<Response> {
  let body: { name?: unknown; scopes?: unknown; workspace_id?: unknown; expires_at?: unknown };
  try {
    body = (await c.req.json()) as typeof body;
  } catch {
    return c.json({ code: "INVALID_BODY", message: "invalid json body" }, 400);
  }
  const name = typeof body.name === "string" ? body.name.trim() : "";
  if (name.length === 0 || name.length > 64) {
    return c.json({ code: "INVALID_NAME", message: "name is required (1-64 chars)" }, 400);
  }
  const scopesIn = Array.isArray(body.scopes)
    ? [...new Set(body.scopes.filter((s): s is string => typeof s === "string"))]
    : [];
  if (scopesIn.length === 0 || scopesIn.some((s) => !VALID_SCOPES.has(s))) {
    return c.json(
      { code: "INVALID_SCOPES", message: "scopes must be a non-empty subset of the observability:* scopes" },
      400,
    );
  }
  let expiresAt: string | null = null;
  if (body.expires_at !== undefined) {
    // Strict ISO-8601 datetime (LOOPTRACE-AUTH-3): `Date.parse` alone accepts loose
    // formats like "Jan 1 2027", contradicting the "ISO datetime" contract. Require
    // the canonical shape AND a real parse before normalizing.
    if (
      typeof body.expires_at !== "string" ||
      !ISO_DATETIME_RE.test(body.expires_at) ||
      Number.isNaN(Date.parse(body.expires_at))
    ) {
      return c.json({ code: "INVALID_EXPIRES_AT", message: "expires_at must be an ISO-8601 datetime (e.g. 2027-01-01T00:00:00Z)" }, 400);
    }
    expiresAt = new Date(body.expires_at).toISOString();
  }

  let caller: CallerCtx | null;
  try {
    caller = await resolveCaller(c, pool, bootstrapToken);
  } catch {
    return c.json({ code: "SERVICE_UNAVAILABLE", message: "auth backend unavailable" }, 503);
  }
  if (caller === null) {
    return c.json({ code: "AUTH_REQUIRED", message: "caller could not be resolved" }, 401);
  }

  // A caller that is not an admin got through the gate on `mint-write` alone: it mints one
  // short-lived write key, in any workspace, and nothing else.
  const mintWriteOnly = !scopeSatisfies(caller.scopes, "observability:admin");
  if (mintWriteOnly) {
    if (!scopeSatisfies(caller.scopes, MINT_WRITE_SCOPE)) {
      return c.json({ code: "SCOPE_INSUFFICIENT", message: "minting requires observability:admin" }, 403);
    }
    if (scopesIn.length !== 1 || scopesIn[0] !== "observability:write") {
      return c.json(
        {
          code: "INSUFFICIENT_SCOPE_FOR_MINT",
          message: `${MINT_WRITE_SCOPE} mints keys with exactly the scope observability:write`,
        },
        403,
      );
    }
    const lifetime = expiresAt === null ? Number.NaN : Date.parse(expiresAt) - Date.now();
    if (!(lifetime > 0 && lifetime <= MINT_WRITE_MAX_LIFETIME_MS)) {
      return c.json(
        {
          code: "INVALID_EXPIRES_AT",
          message: `${MINT_WRITE_SCOPE} needs an expires_at in the future and at most 24 hours away`,
        },
        400,
      );
    }
  }

  // Target workspace = caller's own unless an explicit workspace_id is given.
  const target = mintWriteOnly
    ? mintWriteTarget(c, caller, body.workspace_id)
    : targetWorkspace(c, caller, body.workspace_id);
  if (typeof target !== "string") return target;

  // Anti-escalation guard #1: a privileged scope can only be minted by a caller who holds the
  // scope that guards it.
  for (const s of scopesIn) {
    const guard = PRIVILEGED_MINT_SCOPES.get(s);
    if (guard !== undefined && !scopeSatisfies(caller.scopes, guard)) {
      return c.json(
        { code: "INSUFFICIENT_SCOPE_FOR_MINT", message: `minting scope "${s}" requires the caller to hold it` },
        403,
      );
    }
  }

  const id = newId();
  const { secret, hash, prefix } = newKey();
  const WORKSPACE_SQL = `INSERT INTO workspaces (id, name) VALUES ($1, $1) ON CONFLICT DO NOTHING`;
  const KEY_SQL = `INSERT INTO looptrace_api_keys (id, subject, tenant_id, workspace_id, key_name, key_hash, key_prefix, scopes, expires_at)
     VALUES ($1, $2, 'self', $3, $4, $5, $6, $7::jsonb, $8)`;
  const keyParams = [id, target, target, name, hash, prefix, JSON.stringify(scopesIn), expiresAt];
  // Atomic (LOOPTRACE-AUTH-4): the workspace upsert + key insert run in ONE transaction
  // so a failed key insert never leaves an orphan workspace row. Falls back to two
  // sequential queries when the pool can't pin a connection (e.g. a test stub).
  if (pool.connect !== undefined) {
    const client = await pool.connect();
    try {
      await client.query("BEGIN", []);
      // The row-level policies (migration 0033) admit a row only for the workspace the
      // connection declares, and this pool carries none: a mint runs before any tenant
      // context exists. Declare the workspace being created, for this transaction only,
      // so the setting is gone when the connection returns to the pool. A superuser
      // never needed this, which is how it went unnoticed.
      await client.query("SELECT set_config('app.workspace_id', $1, true)", [target]);
      await client.query(WORKSPACE_SQL, [target]);
      await client.query(KEY_SQL, keyParams);
      await client.query("COMMIT", []);
    } catch (err) {
      await client.query("ROLLBACK", []).catch(() => undefined);
      throw err; // fail loud (Rule 8) → onError → 500
    } finally {
      client.release();
    }
  } else {
    await pool.query(WORKSPACE_SQL, [target]);
    await pool.query(KEY_SQL, keyParams);
  }
  return c.json({ id, name, key_prefix: prefix, scopes: scopesIn, workspace_id: target, secret }, 200);
}

/** GET /v1/admin/keys[?workspace_id=] — list a workspace's active keys (no secrets); the caller's own by default. */
export async function listKeysHandler(
  c: Context,
  pool: AuthPool,
  bootstrapToken: string | undefined,
): Promise<Response> {
  let caller: CallerCtx | null;
  try {
    caller = await resolveCaller(c, pool, bootstrapToken);
  } catch {
    return c.json({ code: "SERVICE_UNAVAILABLE", message: "auth backend unavailable" }, 503);
  }
  if (caller === null) return c.json({ code: "AUTH_REQUIRED", message: "caller could not be resolved" }, 401);
  const target = targetWorkspace(c, caller, c.req.query("workspace_id"));
  if (typeof target !== "string") return target;
  const { rows } = await pool.query<{
    id: string;
    key_name: string;
    key_prefix: string;
    scopes: unknown;
    created_at: Date;
    expires_at: Date | null;
  }>(
    `SELECT id, key_name, key_prefix, scopes, created_at, expires_at FROM looptrace_api_keys
      WHERE workspace_id = $1 AND tenant_id = 'self' AND revoked_at IS NULL
      ORDER BY created_at DESC LIMIT 100`,
    [target],
  );
  const keys = rows.map((r) => ({
    id: r.id,
    name: r.key_name,
    key_prefix: r.key_prefix,
    scopes: typeof r.scopes === "string" ? JSON.parse(r.scopes) : r.scopes,
    created_at: r.created_at instanceof Date ? r.created_at.toISOString() : String(r.created_at),
    expires_at: r.expires_at instanceof Date ? r.expires_at.toISOString() : null,
  }));
  return c.json({ keys }, 200);
}

/** DELETE /v1/admin/keys/:id[?workspace_id=] — revoke a key in a workspace, the caller's own by default (404 leak-guard). */
export async function revokeKeyHandler(
  c: Context,
  pool: AuthPool,
  bootstrapToken: string | undefined,
): Promise<Response> {
  const id = c.req.param("id") ?? "";
  if (!ID_RE.test(id)) return c.json({ code: "NOT_FOUND", message: "not found" }, 404);
  let caller: CallerCtx | null;
  try {
    caller = await resolveCaller(c, pool, bootstrapToken);
  } catch {
    return c.json({ code: "SERVICE_UNAVAILABLE", message: "auth backend unavailable" }, 503);
  }
  if (caller === null) return c.json({ code: "AUTH_REQUIRED", message: "caller could not be resolved" }, 401);
  const target = targetWorkspace(c, caller, c.req.query("workspace_id"));
  if (typeof target !== "string") return target;
  // Existence-leak guard: not-yours / gone / already-revoked all read as 404.
  const { rows } = await pool.query<{ id: string }>(
    `UPDATE looptrace_api_keys SET revoked_at = NOW()
      WHERE id = $1 AND workspace_id = $2 AND tenant_id = 'self' AND revoked_at IS NULL RETURNING id`,
    [id, target],
  );
  if (rows.length === 0) return c.json({ code: "NOT_FOUND", message: "not found" }, 404);
  return c.body(null, 204);
}

import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { createSpanRepository, migrateLatest } from "@looptrace/core/infra";
import type pg from "pg";
import { createApp } from "./app.js";
import { ApiKeyAuthVerifier } from "./auth/api-key-verifier.js";

// `observability:mint-write` is the credential a multi-tenant service (loopprompt) holds to
// export each tenant's spans into that tenant's own workspace. It may mint a short-lived
// `observability:write` key in any workspace and nothing else: no other scope, no listing,
// no revoking, no data access.

const PG_URI = process.env["LOOPTRACE_PG_URI"];
const suite = PG_URI ? describe : describe.skip;
const BOOTSTRAP = "looptrace_bootstrap_admin_secret";
const HOUR_MS = 60 * 60 * 1000;

const inHours = (hours: number): string => new Date(Date.now() + hours * HOUR_MS).toISOString();

suite("observability:mint-write (integration)", () => {
  let pool: pg.Pool;
  let app: ReturnType<typeof createApp>;
  let minter: string;

  beforeAll(async () => {
    const made = createSpanRepository(PG_URI as string);
    pool = made.pool;
    await migrateLatest(pool);
    app = createApp(made.repo, undefined, {
      pool,
      verifier: new ApiKeyAuthVerifier(pool),
      requireCredential: true,
      bootstrapToken: BOOTSTRAP,
    });
  });
  beforeEach(async () => {
    await pool.query("DELETE FROM looptrace_api_keys WHERE id LIKE 'apk-%'");
    const res = await mint(BOOTSTRAP, {
      name: "loopprompt-span-export",
      scopes: ["observability:mint-write"],
    });
    expect(res.status).toBe(200);
    minter = ((await res.json()) as { secret: string }).secret;
  });
  afterAll(async () => {
    await pool.end();
  });

  function mint(token: string, body: unknown): Promise<Response> {
    return app.request("http://x/v1/admin/keys", {
      method: "POST",
      headers: { "content-type": "application/json", authorization: `Bearer ${token}` },
      body: JSON.stringify(body),
    });
  }

  it("mints a write key with an expiry in another workspace", async () => {
    const res = await mint(minter, {
      name: "loopprompt-ws-b",
      scopes: ["observability:write"],
      workspace_id: "ws-b",
      expires_at: inHours(1),
    });
    expect(res.status).toBe(200);
    const body = (await res.json()) as { id: string; workspace_id: string; scopes: string[] };
    expect(body.workspace_id).toBe("ws-b");
    expect(body.scopes).toEqual(["observability:write"]);
    const { rows } = await pool.query<{ workspace_id: string; expires_at: Date | null }>(
      "SELECT workspace_id, expires_at FROM looptrace_api_keys WHERE id = $1",
      [body.id],
    );
    expect(rows[0]?.workspace_id).toBe("ws-b");
    expect(rows[0]?.expires_at).not.toBeNull();
  });

  it.each([
    [["observability:read"]],
    [["observability:write", "observability:read"]],
    [["observability:delete"]],
    [["observability:admin"]],
    [["observability:mint-write"]],
    [["observability:platform-admin"]],
  ])("refuses to mint %j", async (scopes) => {
    const res = await mint(minter, {
      name: "escalation",
      scopes,
      workspace_id: "ws-b",
      expires_at: inHours(1),
    });
    expect(res.status).toBe(403);
    expect(((await res.json()) as { code: string }).code).toBe("INSUFFICIENT_SCOPE_FOR_MINT");
  });

  it("refuses a write key without an expiry", async () => {
    const res = await mint(minter, { name: "no-exp", scopes: ["observability:write"], workspace_id: "ws-b" });
    expect(res.status).toBe(400);
    expect(((await res.json()) as { code: string }).code).toBe("INVALID_EXPIRES_AT");
  });

  it("refuses an expiry past the maximum lifetime", async () => {
    const res = await mint(minter, {
      name: "too-long",
      scopes: ["observability:write"],
      workspace_id: "ws-b",
      expires_at: inHours(25),
    });
    expect(res.status).toBe(400);
    expect(((await res.json()) as { code: string }).code).toBe("INVALID_EXPIRES_AT");
  });

  it("cannot list or revoke keys", async () => {
    const auth = { authorization: `Bearer ${minter}` };
    const own = await app.request("http://x/v1/admin/keys", { headers: auth });
    expect(own.status).toBe(403);
    const other = await app.request("http://x/v1/admin/keys?workspace_id=ws-b", { headers: auth });
    expect(other.status).toBe(403);

    const victim = await mint(BOOTSTRAP, { name: "victim", scopes: ["observability:read"], workspace_id: "ws-b" });
    const victimId = ((await victim.json()) as { id: string }).id;
    const revoke = await app.request(`http://x/v1/admin/keys/${victimId}?workspace_id=ws-b`, {
      method: "DELETE",
      headers: auth,
    });
    expect(revoke.status).toBe(403);
    const { rows } = await pool.query<{ revoked_at: Date | null }>(
      "SELECT revoked_at FROM looptrace_api_keys WHERE id = $1",
      [victimId],
    );
    expect(rows[0]?.revoked_at).toBeNull();
  });

  it("cannot read or delete data", async () => {
    const auth = { authorization: `Bearer ${minter}` };
    const read = await app.request("http://x/v1/traces", { headers: auth });
    expect(read.status).toBe(403);
    const del = await app.request("http://x/v1/datasets/any-dataset", { method: "DELETE", headers: auth });
    expect(del.status).toBe(403);
  });

  it("can only be minted by a platform admin", async () => {
    const tenant = await mint(BOOTSTRAP, {
      name: "tenant-admin",
      scopes: ["observability:admin", "observability:write"],
      workspace_id: "ws-t",
    });
    const tenantSecret = ((await tenant.json()) as { secret: string }).secret;
    const res = await mint(tenantSecret, { name: "escalation", scopes: ["observability:mint-write"] });
    expect(res.status).toBe(403);
    expect(((await res.json()) as { code: string }).code).toBe("INSUFFICIENT_SCOPE_FOR_MINT");
  });
});

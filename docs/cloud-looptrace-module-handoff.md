# LoopTrace — Cloud Module Implementation Handoff

> **Status:** PLANNING COMPLETE — ready for the Cycle 6+1 loop. No code written yet.
> **Author:** planning session (loop-console-rooted), 2026-06-30.
> **Owner decisions locked** — see § 1. Do **not** re-litigate them; implement against them.
> **This is a spec/handoff, not instructions to the model reading it** — execute via the pipeline.

> **Layout note (2026-08).** This document predates the polyrepo split: the `loopscale-data`
> monorepo no longer exists. `loopscale-data/looptrace`, `loopscale-data/loopmem` and
> `loopscale-data/looprag` are now standalone sibling repos under `loopscale-platform/`.
> Read every `loopscale-data/<x>` path below as `loopscale-platform/<x>`. The historical text
> is preserved as written.


This document is the single source of truth for adding a **LoopTrace** module to the LoopScale
cloud product, mirroring the existing **Memory** module exactly. It spans **two repos** and is
split into two sequential workstreams (A → B). Drive each workstream from a session **rooted in
its own repo** (the Cycle 6+1 pipeline, git, CHANGELOG and release are per-repo).

---

## 0. What & why (one screen)

**LoopTrace** (`loopscale-data/looptrace`) is an **OpenTelemetry-native trace explorer for AI agents**
("Jaeger for AI agents"): instrument an agent in a few lines, send spans over OTLP, and explore
every execution, session replay, cost, and tool-call breakdown. It is a sibling data-plane
capability of `loopmem` in the `loopscale-data` monorepo.

The goal: surface LoopTrace in the **LoopScale cloud product** the same way **Memory** is surfaced today —
a cloud-API proxy slice (`internal/loopmem` → `internal/looptrace`) plus a dashboard module
(`pages/memory.tsx` → `pages/looptrace.tsx`), talking to the backend service over **HTTP only**
(acyclic invariant — `loop-console` never imports Go from `looptrace`).

The design assets for the dashboard already exist at
`loop-console/loop-console/dashboard/docs/looptrace/` (Violet Forge DS bundle + the **TraceList**
template). The professional design handoff lives at
`loopscale-data/looptrace/docs/design/looptrace-design-handoff.md`.

---

## 1. Locked decisions (from the planning session — do not change without an ADR)

| # | Decision | Value |
|---|---|---|
| D1 | **Dashboard UI scope (v1)** | **Landing + TraceList** (metrics landing page *plus* a navigable trace table). **TraceDetail 3-pane is deferred** to a later milestone. |
| D2 | **Tenancy technique** | **Exactly the `loopmem` convention** — i.e. the `loopscale-data` house pattern: edge ForwardAuth mints a per-tenant key → service enforces scope per verb → `workspace_id == tenant_id` → resolve a `Principal`, never trust the body → fail-closed → prove isolation through the real edge. |
| D3 | **Memory subsystems to mirror** | **Mirror everything**: client + broker + admin + contract test, routes, **webhooks + exports + delivery history + background worker**, PG migrations, dashboard page, nav, governance, openapi. |
| D4 | **Repo split** | **Both repos, same program**, sequenced **A → B** (real integration, not contract-first-dark). |
| D5 | **Pipeline** | **Full Cycle 6+1 loop** per repo (`/auto-plan` full-pipeline, which pauses at plan-confidence, review, and the human PR-approval gate). |

> **Consequence of D2 + the current state of looptrace:** the `loopmem` tenancy technique
> depends on capabilities `looptrace` **does not have yet** (no auth, no `workspace_id`, no
> scope-in-path, no admin-key API). Therefore **Workstream A (looptrace M22) is a hard
> prerequisite** and must ship before B's integration is real.

---

## 2. The two workstreams & sequencing

```
RUN 1 — Workstream A · looptrace M22  (repo: loopscale-data, service: looptrace)
  Give looptrace its half of the loopscale-data tenant-isolation convention:
    Bearer auth + workspace_id on every table + scope-in-path endpoints + admin-key minting.
  ~60% can be copied/adapted from loopmem. Est. ~1 week (19–28h senior).
  Exit: develop→main PR in loopscale-data, semver tag.
        ↓ (prerequisite for B's real tenant isolation)
RUN 2 — Workstream B · loop-console LoopTrace module  (repo: loop-console, the cloud-API + dashboard)
  Mirror the Memory vertical slice for LoopTrace, talking HTTP-only to looptrace.
  ~22 files / ~8.5k LoC. Exit: develop→main PR in loop-console, semver tag.
```

**How to run each:** open a session **rooted at the repo** (`loopscale-data` for A, `loop-console/loop-console`
for B), confirm branch `develop`, then `/auto-plan "{slug}"` (full pipeline). Each run gates at
plan-confidence, review, and a human-approved PR (never auto-merge to `main` — Unbreakable Rule 4).

> The planning session that produced this handoff was anchored to `loop-console` and **cannot drive
> loopscale-data's pipeline** (sibling repo, cwd is pinned). That is the *only* reason this is a handoff
> rather than an in-place execution.

---

## 3. Workstream A — looptrace M22 (repo: `loopscale-data`, service `looptrace`)

**Roadmap anchor:** `loopscale-data/looptrace/ROADMAP-v3.md:209` — *M22 — Auth + ingestion API keys +
projects/multi-tenant (P0)*. Currently `[ ]` (not shipped).

### 3.1 Current state (the gap)
- **No auth** anywhere — `loopscale-data/looptrace/packages/api/src/server/app.ts:1-425` mounts zero auth middleware.
- **No tenant discriminator** — `loopscale-data/looptrace/packages/core/src/infrastructure/db/schema.ts:30-259`: `spans`, `traces`, `sessions`, `annotations`, `datasets` have **no** `workspace_id`/`subject`.
- **No admin/control-plane API** for minting per-tenant keys.
- Endpoints are global: `GET /v1/traces`, `POST /v1/traces`, `GET /v1/sessions`, `GET /v1/spans/:id`, `/v1/analytics/*`, `/v1/metrics/*`.

### 3.2 The `loopscale-data` convention to satisfy (6 invariants)
Source of truth: `loopscale-data/CLAUDE.md` (lines 36–66) + reference impl `loopmem`.
1. **Close CWE-441 with both halves:** edge strips the customer key (ForwardAuth `Del`-then-set) so the service only sees a gateway-minted per-tenant key; **the service enforces scope per verb**.
2. **`workspace_id == tenant_id`** — every row carries `workspace_id`; every query scoped by the resolved Principal's workspace.
3. **Resolve a `Principal`, never trust the body** — auth resolves `Principal{workspaceId, role, scopes}` from the credential; handlers read workspace from the Principal.
4. **Per-verb scope enforcement** — `requireScopeOnPrincipal(looptrace:read|write|delete)` on every data route; `platform-admin` implies only `admin` (key lifecycle), never a data scope.
5. **Fail closed** — missing/unresolvable credential → `401` in multi-tenant mode.
6. **Prove isolation through the REAL edge** — a hermetic ForwardAuth e2e job asserting cross-tenant isolation + fail-closed deny (`make e2e-edge`, the `#113` pattern).

### 3.3 loopmem reference (copy ~60%)
| What | loopmem file:line |
|---|---|
| App + bearer middleware mount | `loopscale-data/loopmem/packages/api/src/server/app.ts:9-58, 176-406` |
| `bearerAuth` + `requireScopeOnPrincipal` + `getPrincipal` | `…/auth/middleware.ts:13-216` |
| Scope hierarchy (admin ⊃ read/write/delete) | `…/auth/scope-hierarchy.ts` |
| Bearer/API-key verifiers | `…/auth/bearer-verifier.ts`, `…/auth/api-key-verifier.ts` |
| Admin key-minting handler (`POST /v1/admin/keys` + list/delete/rotate/lineage) | `…/handlers/admin-keys.ts:171-438` |
| Scope verifier (admin gate) | `…/auth/scope-verifier.ts:77-157` |
| Schema: workspaces / loopscale_api_keys / admin_config | `…/core/src/infrastructure/db/schema.ts:83-135, 590-641` |
| Migrations to mirror | `…/core/dist/infrastructure/db/migrations/0012_loopscale_api_keys.sql`, `0016_workspaces.sql`, `0017_workspace_members.sql` |

### 3.4 A — implementation checklist (TDD per the cycle)
1. **Scopes enum:** `looptrace:ingest` (POST traces), `looptrace:read` (GET traces/sessions/analytics/metrics), `looptrace:write` (tags/annotations/datasets mutations), `looptrace:admin` (admin routes). `looptrace:platform-admin` ⊃ `looptrace:admin` only.
2. **Schema migration (non-destructive):** add `workspace_id text NOT NULL DEFAULT 'default'` to `spans`, `traces`, `sessions`, `replay_sessions`, `trace_tags`, `span_evaluations`, `annotations` (decide if `datasets` are global or scoped). Add `workspaces`, `users`/`members`, `loopscale_api_keys`, `admin_config` tables (copy from loopmem). Backfill existing rows → `workspace_id='default'`; seed a `default` workspace + bootstrap admin.
3. **Auth middleware:** copy `bearerAuth`, `requireScopeOnPrincipal`, scope-hierarchy, verifiers; mount on `/v1/*` before data routes. Dev fallback `DEFAULT_PRINCIPAL` (workspace `default`) for single-tenant local mode.
4. **Repository scoping:** every read query gets `AND workspace_id = $principal.workspaceId`; every ingest `INSERT` sets `workspace_id` from the Principal (never the body).
5. **Endpoints — scope-in-path** (mirror loopmem's `/v1/scopes/:type/:id/...`):
   - ingest: `POST /v1/scopes/looptrace/:projectId/traces` (OTLP)
   - reads: `GET /v1/scopes/:type/:id/traces`, `…/traces/:traceId`, `…/spans/:spanId`, `…/sessions`, `…/sessions/:id`, `…/analytics/*`, `…/metrics/*`
   - Keep legacy global `/v1/*` only as a `default`-workspace fallback behind `requireScopeOnPrincipal('looptrace:read')` if backward-compat with existing OTLP exporters is needed (decide in plan).
6. **Admin API:** copy `POST /v1/admin/keys` (+ list/delete/rotate/lineage), gated `looptrace:admin`; bootstrap token `LOOPTRACE_ADMIN_BOOTSTRAP_TOKEN` (single-use, atomic consume).
7. **Edge wiring:** register the ForwardAuth route per `loop-console/loopscale-workspace/docs/adding-a-microservice.md` + `tenancy-contract.md`; the cloud-side ForwardAuth reference is `loop-console/internal/routes/forward_auth.go`.
8. **Tests (critical):** contract tests assert every query carries the `workspace_id` filter; hermetic ForwardAuth e2e asserts cross-tenant isolation + fail-closed (`make e2e-edge`). This is the M22 ship gate.

### 3.5 A — risks
- **Cross-workspace leak** (a query missing `WHERE workspace_id`) — CRITICAL. Mitigate with contract tests per query.
- **Breaking existing OTLP exporters** hitting global `/v1/traces` — keep a `default`-workspace fallback or a deprecation window.
- **Key-rotation lineage / bootstrap atomicity** — copy loopmem's constraints + tests verbatim.

---

## 4. Workstream B — loop-console LoopTrace module (repo: `loop-console/loop-console`)

Mirror of the Memory vertical slice. **Reference everything against the Memory files cited below.**
Talk to looptrace **over HTTP only** (acyclic invariant — `loop-console/CLAUDE.md` Rule 6).

### 4.1 The seam contract (`openapi/looptrace.yaml`)
Author a `loop-console/openapi/looptrace.yaml` that mirrors `loop-console/openapi/loopmem.yaml`'s shape
but for the **scoped LoopTrace endpoints that A exposes** (the subset the cloud-API actually calls):
`GET /v1/scopes/{type}/{id}/traces`, `…/traces/{traceId}`, `…/sessions`, `…/sessions/{id}`,
`…/analytics/cost`, `…/analytics/tools`, `…/metrics/observability`, `…/metrics/north-star`,
plus admin `POST /v1/admin/keys` (for the broker). A consumer-driven **contract test**
(`internal/looptrace/contract_test.go`, mirror of `internal/loopmem/contract_test.go`) pins it via
kin-openapi/openapi3filter.

### 4.2 B — file checklist (dependency order)
| # | File | New/Edit | Mirror of |
|---|---|---|---|
| 1 | `internal/config/config.go` | Edit (+~40 LoC) | `LoopTraceBaseURL`/`LoopTraceAPIKey`/`LoopTracePlatformAdminKey`/`LoopTraceSkipCapabilityCheck`, mirror `Loopmem*` at `config.go:95-116` |
| 2 | `openapi/looptrace.yaml` | New (~250) | `openapi/loopmem.yaml` |
| 3 | `internal/looptrace/client.go` | New (~800) | `internal/loopmem/client.go:1-855` |
| 4 | `internal/looptrace/admin_client.go` | New (~200) | `internal/loopmem/admin_client.go` |
| 5 | `internal/looptrace/broker.go` | New (~200) | `internal/loopmem/broker.go` (per-tenant LRU + singleflight, fail-closed) |
| 6 | `internal/looptrace/contract_test.go` | New (~300) | `internal/loopmem/contract_test.go` |
| 7 | `internal/routes/looptrace.go` | New (~900) | `internal/routes/memory.go:1-833` (handlers, `writeUpstreamError` fail-closed allowlist, id regex guards) |
| 8 | `internal/routes/looptrace_webhooks.go` | New (~250) | `internal/routes/memory_webhooks.go:1-235` |
| 9 | `internal/routes/looptrace_webhook_deliveries.go` | New (~350) | `internal/routes/memory_webhook_deliveries.go:1-346` |
| 10 | `internal/routes/looptrace_exports.go` | New (~350) | `internal/routes/memory_exports.go:1-336` |
| 11 | `internal/looptrace_webhook_worker/worker.go` | New (~300) | `internal/memory_webhook_worker/worker.go:1-264` (FOR UPDATE SKIP LOCKED, backoff, dead_letter @9) |
| 12 | `internal/looptrace_webhook_worker/dispatcher.go` | New (~200) | `internal/memory_webhook_worker/dispatcher.go` |
| 13 | `cmd/main.go` | Edit (+~200) | broker init + `/v1/looptrace/*` (Bearer scopes) + `/v1/dashboard/looptrace/*` (requireJWT) + worker goroutine + metering/scope registration (grep `"memory": {Minter: loopmemBroker`) |
| 14 | `dashboard/src/pages/looptrace.tsx` | New (~250) | `dashboard/src/pages/memory.tsx:1-234` **+ a TraceList table** (D1) |
| 15 | `dashboard/src/pages/looptrace.test.tsx` | New (~150) | `dashboard/src/pages/memory.test.tsx` |
| 16–19 | `tests/unit/looptrace_{handlers,webhooks,exports,webhook_deliveries}_test.go` | New | `tests/unit/memory_*_test.go` |
| 20 | `tests/e2e/looptrace_e2e_test.go` | New (~600) | `tests/e2e/memory_e2e_test.go` |
| 21 | `dev/sql/02-create-looptrace-tables.sql` | New (~80) | `looptrace_webhooks`, `looptrace_webhook_deliveries`, `looptrace_exports` (schemas in § 4.4) |
| 22 | `docs/dashboard-governance.md` | Edit (+~50) | add a **LoopTrace Section** mandate mirroring the Memory Section |

### 4.3 B — route surface (mirror Memory's dual surface)
- **SDK surface** `/v1/looptrace/*` — `auth.RequireScope(db, "looptrace:read"|"looptrace:write"|"looptrace:admin")` per verb.
  - `GET /list` (traces), `GET /metrics`, `GET /sessions`, `GET /analytics/*` → `looptrace:read`
  - `/webhooks/*`, `/exports/*` → `looptrace:admin`
- **Dashboard surface** `/v1/dashboard/looptrace/*` — `requireJWT` (browser sessions), same handlers.
- **Broker init:** `looptrace.NewBroker(adminClient, 1024, time.Hour, []string{"looptrace:read","looptrace:write","looptrace:admin"})`; key resolver mints per-tenant via `KeyForTenant(ctx, u.AccountID, u.TenantID)`; fail-closed (no master fallback).

### 4.4 B — PG schemas (mirror Memory)
```sql
CREATE TABLE looptrace_webhooks (
  id TEXT PRIMARY KEY,           -- lwh-{16hex}
  subject TEXT NOT NULL, tenant_id TEXT NOT NULL,
  url TEXT NOT NULL, label TEXT NOT NULL,
  events JSONB NOT NULL, secret TEXT NOT NULL,   -- whsec_<43 b64url>
  created_at TIMESTAMP DEFAULT NOW(), revoked_at TIMESTAMP NULL );
CREATE TABLE looptrace_webhook_deliveries (
  id TEXT PRIMARY KEY,           -- lwd-{16hex}
  webhook_id TEXT NOT NULL REFERENCES looptrace_webhooks(id),
  event_type TEXT NOT NULL, payload JSONB NOT NULL,
  status TEXT NOT NULL DEFAULT 'pending',
  attempt_count INT DEFAULT 0,
  last_response_status INT NULL, last_response_body TEXT NULL, last_error_message TEXT NULL,
  next_attempt_at TIMESTAMP NULL, created_at TIMESTAMP DEFAULT NOW(), completed_at TIMESTAMP NULL,
  CHECK (status IN ('pending','delivering','delivered','failed','dead_letter')) );
CREATE TABLE looptrace_exports (
  id TEXT PRIMARY KEY,           -- looptrace-export-{uuid}
  subject TEXT NOT NULL, tenant_id TEXT NOT NULL, display_name TEXT NULL,
  status TEXT DEFAULT 'pending', error_message TEXT NULL, file_path TEXT NULL,
  created_at TIMESTAMP DEFAULT NOW(), completed_at TIMESTAMP NULL );
```

### 4.5 B — webhook events & export semantics (decide in `/to-plan`)
- **Events:** LoopTrace is read-mostly, so candidate events are observability-shaped, e.g.
  `looptrace.trace.errored`, `looptrace.trace.ingested`, `looptrace.eval.completed`. Confirm the real set against
  what looptrace can emit (it may need an outbound hook in A — coordinate across the seam).
- **Export:** "export" of a LoopTrace dataset = paginate traces (or a dataset) → JSON file, mirroring
  `memory_exports` worker. Confirm whether the unit of export is traces, sessions, or datasets.

### 4.6 B — dashboard (Landing + TraceList, D1)
- `pages/looptrace.tsx`: `useRequireAuth()`; query `GET /v1/dashboard/looptrace/metrics` (`throwOnError:true`);
  loading → skeletons; error → `Alert` (never fabricate zeros — Memory ADR D2); success → StatTiles +
  observability charts **+ a navigable TraceList table** of `GET /v1/dashboard/looptrace/list`.
- DS: import from `@getloopscale/ui` (`Alert`, `Button`, `Card`, `PageShell`, `Skeleton`, `StatTile`,
  `TokenUsageChart`, `Table`/`DataTable`) — the Violet Forge bundle + the **TraceList** reference
  template are already at `dashboard/docs/looptrace/`.
- Nav/sidebar: register the LoopTrace route alongside Memory.
- **CR-9 (cloud abstraction):** never leak internal infra terms in user-facing strings
  (`Kubernetes`/`cluster`/`tenant_id`/etc.) — use product language (trace, run, span, cost).
- Add the **LoopTrace Section** mandate to `docs/dashboard-governance.md`.

---

## 5. looptrace API surface (what B proxies) — current global form
Source: `loopscale-data/looptrace/packages/api/src/server/app.ts:44-65` (will become scope-in-path after A).
- Ingest: `POST /v1/traces` (OTLP json/protobuf+gzip)
- Traces: `GET /v1/traces` (filters: status/model/from/to/order_by/dir/limit/q/span_query/tag/format), `GET /v1/traces/:id` (span tree), `GET /v1/traces/:id/cost`, `GET /v1/spans/:id`
- Sessions: `GET /v1/sessions`, `GET /v1/sessions/:id`
- Analytics/metrics: `GET /v1/analytics/cost`, `/v1/analytics/tools`, `/v1/agents`, `/v1/metrics/north-star`, `/v1/metrics/observability`, `/v1/metrics/evaluators`
- Tags / annotations / datasets / replay-sessions (later milestones).
- Health: `GET /v1/health`, `GET /v1/health/db`. Port `:4318` (`LOOPTRACE_PORT`).

`TraceListItem` shape: `traceId, sessionId?, name?, startTimeUnixNano, durationMs, statusCode,
totalTokens, model?, costUsd?, inputPreview?, outputPreview?, evaluationsCount?`
(`loopscale-data/looptrace/packages/core/src/domain/trace-list.ts`).

---

## 6. References
- **looptrace** README `loopscale-data/looptrace/README.md`; routes `…/packages/api/src/server/app.ts`; schema `…/packages/core/src/infrastructure/db/schema.ts`; roadmap `…/ROADMAP-v3.md`; design handoff `…/docs/design/looptrace-design-handoff.md`.
- **loopmem** (reference impl for A): `loopscale-data/loopmem/packages/api/src/server/{app.ts,auth/,handlers/admin-keys.ts}`.
- **loopscale-data convention:** `loopscale-data/CLAUDE.md` (6 invariants); edge wiring `loop-console/loopscale-workspace/docs/{adding-a-microservice,tenancy-contract,local-env-system-design}.md`.
- **loop-console Memory slice (reference impl for B):** `internal/loopmem/`, `internal/routes/memory*.go`, `internal/memory_webhook_worker/`, `dashboard/src/pages/memory.tsx`, `openapi/loopmem.yaml`, `docs/dashboard-governance.md`, `internal/routes/forward_auth.go`.
- **Dashboard design assets:** `loop-console/loop-console/dashboard/docs/looptrace/` (Violet Forge DS + TraceList template).

---

## 7. How to start (per repo)
1. **RUN 1 (loopscale-data):** open a session rooted at `<workspace>/loopscale-data`,
   confirm `git branch --show-current` == `develop`, then `/auto-plan "looptrace-m22-auth-tenancy"`
   (cite this handoff § 3 as prior art). Ship the develop→main PR for the `looptrace` service.
2. **RUN 2 (loop-console):** after A is merged, open a session rooted at
   `<workspace>/loop-console/loop-console`, confirm `develop`, then
   `/auto-plan "loop-console-looptrace-module"` (cite this handoff § 4 as prior art).
3. Both runs gate at plan-confidence, review, and a **human-approved** PR. Never auto-merge `main`.

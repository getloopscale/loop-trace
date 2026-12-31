# LoopTrace

**See what your AI agents actually did.** LoopTrace is an OpenTelemetry-native
trace explorer for AI agents — instrument an agent in a few lines, send its
spans over OTLP, and explore every execution, session replay, cost, and
tool-call breakdown in a UI. Think "Jaeger for AI agents".

One command brings up the whole thing — API, database, and UI — at
**http://localhost:4318**.

## Quickstart — zero to your first trace

You need Docker and Node ≥ 20 (with `pnpm`).

### 1. Start the stack

```bash
git clone https://github.com/getloopscale/loop-trace.git
cd looptrace
echo "LOOPTRACE_PG_PASSWORD=$(openssl rand -hex 24)" > .env
docker compose up -d
```

Compose refuses to start without `LOOPTRACE_PG_PASSWORD`. `docker compose up` brings up Postgres + the API, applies the database
migrations on boot, and serves the Trace Explorer UI from the API at the same
origin. Open **http://localhost:4318** — the UI is there, ready and empty.

### 2. Instrument an agent

The SDK instruments a TS/Node agent in ≤ 10 lines:

```ts
import { initLoopTrace, startAgent, recordToolCall } from "@looptrace/sdk";

const looptrace = initLoopTrace({ endpoint: "http://localhost:4318", serviceName: "example-agent" });
const traceId = await startAgent(looptrace.tracer, "checkout", async (span) => {
  span.setModel("gpt-4o").setProvider("openai").setUsage({ inputTokens: 12, outputTokens: 8 });
  recordToolCall(span, "search-products", { query: "running shoes" });
  return span.raw.spanContext().traceId;
});
await looptrace.shutdown();
```

Point your instrumented agent at the running stack and run it:

```bash
LOOPTRACE_ENDPOINT=http://localhost:4318 pnpm tsx path/to/your-agent.ts
```

### 3. See the trace

Refresh **http://localhost:4318** — your execution appears in the list. Click in
to explore the span tree, step through the session replay, and view cost +
tool analytics.

That's the whole loop: **install the SDK → instrument → `docker compose up` →
see the trace.**

## Installing the SDK in your own project

The SDK packs into a local tarball you can install anywhere:

```bash
pnpm --filter @looptrace/sdk pack --pack-destination .
npm install ./looptrace-sdk-0.0.0.tgz
```

(Within this monorepo, packages reference the SDK via the pnpm workspace.)

## Observe Claude Code in LoopTrace

Claude Code is itself an AI agent — point its OpenTelemetry trace export at a running
LoopTrace and its sessions show up as first-class executions (model, tokens, cost, input,
and session grouping). With the stack up (`docker compose up` → `http://localhost:4318`):

```bash
# set the traces-only recipe in your shell, then run Claude Code as usual
eval "$(scripts/looptrace-instrument-claude.sh)"          # or: ... <your-looptrace-endpoint>
claude -p "summarize this repo"
```

The helper enables Claude Code's telemetry + beta trace export, disables metrics/logs
(LoopTrace ingests spans), and routes OTLP/HTTP to `<endpoint>/v1/traces`. Open the Trace
Explorer to see the run as a waterfall with cost and tokens, grouped into a session.

How it works: an extensible **agent adapter** (selected by the span's `service.name`)
maps Claude Code's attribute convention onto LoopTrace's typed fields — so other external
agents integrate by adding one adapter, with no change to existing traces.

**Caveats.** Claude Code's trace export is **beta** (`CLAUDE_CODE_ENHANCED_TELEMETRY_BETA`);
the span schema may change. Claude Code spans carry `user.email` / `user.id` /
`account_uuid` and — with `OTEL_LOG_USER_PROMPTS=1` — the prompt text, so send telemetry
only to a LoopTrace you trust.

## Monitors, and why they are not guardrails

A **Monitor** is a threshold over evaluator verdicts. It runs *after* the fact: a trace is scored,
the score crosses a line you set, and the breach notifies through your webhook. It observes. It
never sits in your request path and it never blocks anything.

A monitor breaches on each trace whose verdict crosses its line, or, with `windowSize` and
`rateThreshold`, when that share of the last `windowSize` evaluated traces breaches (for example
`label_eq sent_back`, `windowSize: 50`, `rateThreshold: 0.2`). A rate monitor notifies once when it
enters a breach and again only after it has recovered.

With `webhookUrl`, the server POSTs each breach once, signed the
[Standard Webhooks](https://www.standardwebhooks.com) way: `webhook-id` (the same on every retry, so
deduplicate on it), `webhook-timestamp` and `webhook-signature`, an HMAC-SHA256 over
`<id>.<timestamp>.<body>` keyed by the `whsec_` secret. The response to `POST /v1/monitors` is the
only place that secret is ever returned; pass your own as `webhookSecret` to choose it. A receiver
that does not answer 2xx is tried again with exponential backoff (30 seconds doubling up to an hour,
8 tries in all). `GET /v1/monitors/:id/deliveries` shows each delivery, its status and its last
answer.

A webhook reaches only a host its workspace allowed. `POST /v1/webhook-hosts` with `{"host":
"hooks.example.com"}` allows one, `GET /v1/webhook-hosts` lists them and `DELETE
/v1/webhook-hosts/:host` removes one. A workspace may allow only a public host: an address that is or
a name that resolves to a private, loopback, link-local or metadata address is refused. Allowing a
host never lifts that check. The URL is resolved and checked again when the monitor is saved and
before every send, so a name that later resolves to a private address is not called and the delivery
records why. The operator's `LOOPTRACE_WEBHOOK_ALLOWED_HOSTS` names hosts that every workspace may
reach whatever they resolve to, and only such a host may use plain http.

A **guardrail** is the opposite: something inline in *your* application that inspects a request or a
response and refuses it. LoopTrace does not provide one, and deliberately so — an observability data
plane is not a policy-enforcement proxy, and putting one in the request path would mean an outage in
the observability layer becomes an outage in your product.

`guardrail` therefore appears in LoopTrace in exactly one place: as a **span kind**. When your app's
own blocker runs, you emit a span of kind `guardrail` and LoopTrace records what it did. The blocking
is yours; the observation is ours. Both reference implementations in this space draw the line in the
same place — Arize Phoenix states it plainly: *"Phoenix doesn't block requests — your app does.
Guardrails block in real-time. Evaluators measure asynchronously."*

The capability was called "Guards" until v0.62.0. The name promised enforcement that was never
implemented and, per the above, was never going to be. `/v1/guards*` remains as a deprecated alias
for one release; `/v1/monitors*` is canonical.

| | Runs | Can block? | Lives in |
|---|---|---|---|
| Evaluator | after the trace | no | LoopTrace |
| **Monitor** | after the evaluator | **no** | LoopTrace |
| Guardrail | inline, on the request | yes | **your application** |

## How it works

- **SDK** (`@looptrace/sdk`) emits OTLP `gen_ai` spans over HTTP.
- **API** (`@looptrace/api`, [Hono](https://hono.dev)) ingests OTLP
  (`POST /v1/traces`, JSON + protobuf), persists spans to Postgres via
  [Drizzle](https://orm.drizzle.team), and exposes read endpoints under `/v1/*`.
  It also serves the built UI same-origin, so there is one port and no CORS.
- **UI** (`@looptrace/web`, React + Vite) is the Trace Explorer: execution
  list, span tree, session replay, cost view, and tool analytics.
- **Storage** is plain Postgres 16. Spans are the source of truth; traces and
  sessions are aggregates recomputed from spans.

## Configuration

| Env var | Default | Purpose |
|---|---|---|
| `LOOPTRACE_PG_URI` | (required by the API) | Postgres connection string |
| `LOOPTRACE_RETENTION_DAYS` | (unset: retention off) | Days of trace data to keep. Every `LOOPTRACE_RETENTION_SWEEP_HOURS` (default 6) the server drops the weekly `spans` partitions that ended before the cutoff, by the time each span was ingested, so data can stay up to seven days longer |
| `LOOPTRACE_WORKER_PG_URI` | (unset) | Connection retention prunes through, as `looptrace_worker`, a member of the database owner. Needed when row level security confines the owner; the server refuses to start with retention on when its retention connection cannot see every workspace |
| `LOOPTRACE_REQUIRE_CREDENTIAL` | (unset: single-tenant) | Multi-tenant mode. Only `true` or `1` (any case) turn it on. When on, every request needs a `looptrace_live_*` API key, which resolves to its workspace through the `looptrace_api_keys` table, and a request without one gets 401. When off, requests fall back to the `default` workspace. Turn it on for any shared deployment; see `SECURITY.md` |
| `LOOPTRACE_PLATFORM_ADMIN_BOOTSTRAP` | (unset: no bootstrap token) | Bootstrap admin token for `/v1/admin/keys`. A bearer that matches it exactly passes the `observability:admin` check, so it can mint the first admin key. It opens only the admin routes, not the data plane. Blank values are ignored. Treat it as a secret and keep it long and random |
| `LOOPTRACE_WEBHOOK_ALLOWED_HOSTS` | (unset) | Comma separated host names or IP literals the monitor webhooks of every workspace may reach, even when they resolve to a private, loopback or link-local address, over http too. Name only hosts you run. A workspace allows its own public hosts with `POST /v1/webhook-hosts` |
| `LOOPTRACE_MONITOR_ALERTS` | (on) | `0` turns off the delivery of monitor breaches to webhooks. It runs on the retention connection (`LOOPTRACE_WORKER_PG_URI` when set), and logs an error and stays off when that connection cannot see every workspace |
| `LOOPTRACE_PORT` | `4318` | Port the API + UI listen on |
| `LOOPTRACE_WEB_DIST` | `packages/web/dist` | CWD-relative path to the built UI bundle |
| `LOOPTRACE_PG_PASSWORD` | (required by compose) | Postgres password in compose. It goes into the API's connection URI, so keep it URL-safe |
| `LOOPTRACE_PG_PORT` | `5432` | Host port mapped to Postgres in compose |
| `LOOPTRACE_PG_BIND` | `127.0.0.1` | Host address compose publishes Postgres on. `0.0.0.0` publishes it on every interface |
| `LOOPTRACE_API_PORT` | `4318` | Host port mapped to the API in compose |
| `LOOPTRACE_API_BIND` | `127.0.0.1` | Host address compose publishes the API on. `0.0.0.0` publishes it on every interface |

## V1 ship criterion

The V1 ship criterion is a single automated end-to-end test that walks the whole
journey from a clean `docker compose up`: bring up the stack, instrument and run
an agent, ingest spans over OTLP, see the execution tree in the Explorer, walk
the session replay, and check cost + tool analytics. It is the binary gate —
when it is green, the journey works end to end:

```bash
pnpm test:e2e   # includes the 6-step ship gate from a clean composed stack
```

The product target is that a developer completes this journey in **under 15
minutes**. The automated gate runs in seconds; the 15-minute figure is the
human-onboarding budget, stated against a **reference environment** so the number
is reproducible:

- **Reference environment:** a developer laptop with a 4-core/8-thread CPU, 16 GB
  RAM, an SSD, and a broadband connection (for the first image pull). Cold start
  is dominated by the one-time Docker image build/pull; subsequent `docker
  compose up` runs are near-instant. On constrained hardware or a slow network
  the first run can take longer — the budget is about the steps, not the bytes.

## North-star metrics

LoopTrace watches its own usage. The `/metrics` view (and `GET /v1/metrics/north-star`)
shows **traces ingested per day** (real telemetry arriving) and **replay sessions
per week** (active debugging engagement).

## Development

```bash
pnpm install
pnpm build                 # typecheck + compile the libraries
pnpm test                  # contract tests (no Postgres needed)
pnpm test:integration      # integration tests (needs LOOPTRACE_PG_URI)
pnpm test:e2e              # end-to-end against a composed stack
pnpm --filter @looptrace/web dev   # UI dev server (calls the API on :4318)
```

## Platform integration

LoopTrace is a **Level-2 (Model B) capability** behind the LoopZero unified edge at `/v1/looptrace` — a customer
uses it multi-tenant with a single `loopzero_live_*` platform key; the edge mints a per-tenant key and
LoopTrace enforces scope per verb (`observability:read`/`observability:write`/`observability:delete`). All six data-plane invariants are
closed — see [`.claude/knowledge-base/adrs/0001-model-b-level-2-graduation.md`](./.claude/knowledge-base/adrs/0001-model-b-level-2-graduation.md)
(the M37–M43 edge-integration roadmap was retired in `675e6cb`). Multi-tenant UI is the
central LoopZero dashboard via the `/v1/dashboard/looptrace/*` read BFF (the same-origin SPA in this repo stays
single-tenant / local-dev).

## License

Proprietary. All rights reserved. See [LICENSE](./LICENSE). Third-party attributions are in [NOTICE](./NOTICE).

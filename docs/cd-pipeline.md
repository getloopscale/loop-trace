# looptrace CD pipeline

Adopted from the ecosystem playbook (`looprag/docs/cd-pipeline-playbook.md`). This file records
what is **different here** and why. Everything not mentioned follows the playbook unchanged.

## Behaviour

```
develop push → SAST + Integration → build → GHCR :develop → deploy dev ✓
tag v*  push → build → GHCR :X.Y.Z :latest → SBOM + cosign → deploy SKIPPED
```

The dev deploy passes only when three things hold: the running image's OCI revision label equals
the deployed commit, `/v1/healthz` is green, and `/v1/healthz/ready` is green.

## Where looptrace differs from the reference

| | looprag | looptrace | Why |
|---|---|---|---|
| Services deployed | `api` + `worker` | `api` only | looptrace has no worker; evaluation runs in-process on the sweep. |
| Database | `pgvector` in the deploy stack | `postgres` inherited, never touched | The dev host's `looptrace_postgres` holds real data — monitors, evaluators, months of traces. A deploy that can recreate the database is a deploy that can lose it. |
| Build step in CI | none | `pnpm build` before `test:integration` | `looptrace-api` resolves `looptrace-core` through its built `dist/`, so an unbuilt core imports stale symbols. Not hypothetical: during M136 typecheck stayed green while the API imported a renamed symbol and 500'd at runtime. |
| Probe paths | already canonical | migrated from `/health`, `/ready`, `/version` | The semantics were already right (M94 built the liveness/readiness split deliberately); only the paths were per-service. A deploy gate that must learn per-service paths is a gate nobody reuses. |

## Deploy target

- **Host:** `165.227.121.20` (`loopscale-e2e-runner`) — shared with the local platform, so nothing here
  may disturb a neighbour.
- **Directory:** `/home/user/loopscale-data-plane/looptrace`
- **Runner:** `loopscale-ci-looptrace` on `167.172.23.229` (`loopscale-ci-runner`), one runner per repo.
- **Port:** the API publishes `18084` (Caddy and loop-console's `LOOPTRACE_BASE_URL` both point at it);
  Postgres stays on `5434` so it cannot collide with a sibling.

## Runtime config lives on the host, not in a process

`/home/user/loopscale-data-plane/looptrace/.env`, mode `0600`, written by the deploy from repo secrets.

This is the playbook's rule and it earned its place here the hard way. looptrace ran for months as
a bare `node` process launched by hand. Restarting it during the M136 deploy, the env exports were
retyped from memory and `LOOPTRACE_JUDGE_API_KEY` was omitted — the judge constructs fail-closed to
`null` when unconfigured and logs nothing at boot, so dev-public ran with LLM-judge evaluation
silently disabled and no probe would ever have reported it.

Config that exists only inside a running process is config you lose the first time a human restarts
that process under pressure. The `.env` survives the restart; the pipeline rewrites it every deploy.

## Secrets and variables

| Name | Kind | Purpose |
|---|---|---|
| `DEV_SSH_KEY` | secret | Dedicated ed25519 deploy key; the runner SSHes to the dev host with it |
| `LOOPTRACE_PLATFORM_ADMIN_BOOTSTRAP` | secret | Bootstrap admin token — mints API keys |
| `LOOPTRACE_JUDGE_API_KEY` | secret | LLM-judge provider key |
| `DEV_HOST` | variable | `165.227.121.20` |
| `DEV_DEPLOY_DIR` | variable | `/home/user/loopscale-data-plane/looptrace` |
| `LOOPTRACE_JUDGE_BASE_URL` | variable | `https://api.openai.com/v1` — not a secret |
| `GITHUB_TOKEN` | auto | Pushes to GHCR and pulls on the host; no PAT |

## The integration lane cannot pass by skipping

~48 integration suites gate on `LOOPTRACE_PG_URI` and self-skip when it is absent — correct on a
laptop without Docker, catastrophic for a required lane, which would report green having executed
nothing.

Be precise about what the guard in `test/integration-global-setup.ts` does and does not buy: a URI
that is *set but broken* does NOT cause a silent skip, because the suites gate on the variable being
**present** — they run and fail loudly. The guard's actual value is naming a mis-resolved service
port once instead of scattering it across 48 connection errors. The genuinely silent path — the
variable unset AND the globalSetup not running, because vitest was invoked without
`-c vitest.integration.config.ts` — cannot be closed from inside a setup that did not run. The CI
lane closes it by always going through `pnpm test:integration`.

## Cutting a release

Unchanged from the playbook: roll the CHANGELOG on `develop`, open the release PR, a **human**
merges it (Unbreakable Rule 4), then tag the merge commit. The `v*` push builds and signs; the dev
host is untouched — verify with `GET /v1/version` still showing the previous develop sha.

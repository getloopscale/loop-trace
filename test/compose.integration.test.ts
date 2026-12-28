import { spawnSync } from "node:child_process";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

import { describe, expect, it } from "vitest";

/**
 * What `docker compose` resolves from the compose files, asked of `docker compose config` itself so
 * the interpolation rules are Docker's, not a copy of them. Each run gets an empty env file and an
 * environment with no LOOPTRACE_* variable but the ones the test sets, so a developer's `.env` or
 * shell never decides the result.
 */
const REPO_ROOT = resolve(fileURLToPath(import.meta.url), "../..");
const EMPTY_ENV_FILE = join(mkdtempSync(join(tmpdir(), "looptrace-compose-")), "empty.env");
writeFileSync(EMPTY_ENV_FILE, "");

interface PublishedPort {
  host_ip?: string;
  target: number;
  published: string;
}
interface ResolvedService {
  environment?: Record<string, string | null>;
  ports?: PublishedPort[];
}
interface ResolvedProject {
  services: Record<string, ResolvedService>;
}

function composeConfig(file: string, vars: Record<string, string>) {
  const env: NodeJS.ProcessEnv = {};
  for (const [key, value] of Object.entries(process.env)) {
    if (!key.startsWith("LOOPTRACE_") && !key.startsWith("EDGE_")) env[key] = value;
  }
  const run = spawnSync(
    "docker",
    ["compose", "-f", file, "--env-file", EMPTY_ENV_FILE, "config", "--format", "json"],
    { cwd: REPO_ROOT, env: { ...env, ...vars }, encoding: "utf8" },
  );
  if (run.error) throw run.error;
  return {
    status: run.status,
    stderr: run.stderr,
    project: () => JSON.parse(run.stdout) as ResolvedProject,
  };
}

const PASSWORD = { LOOPTRACE_PG_PASSWORD: "test-password" };

describe("docker-compose.yaml", () => {
  it("passes every LOOPTRACE_JUDGE_* variable that is set to the api", () => {
    const judge = {
      LOOPTRACE_JUDGE_BASE_URL: "https://judge.example/v1",
      LOOPTRACE_JUDGE_MODEL: "judge-model",
      LOOPTRACE_JUDGE_API_KEY: "judge-key",
      LOOPTRACE_JUDGE_TEMPERATURE: "0",
    };
    const run = composeConfig("docker-compose.yaml", { ...PASSWORD, ...judge });
    expect(run.status, run.stderr).toBe(0);
    expect(run.project().services["api"]?.environment).toMatchObject(judge);
  });

  it("leaves an unset judge temperature out of the api, since an empty one stops the api at boot", () => {
    const run = composeConfig("docker-compose.yaml", PASSWORD);
    expect(run.status, run.stderr).toBe(0);
    // null is how compose writes a variable with no value: the container gets it only when it is set.
    expect(run.project().services["api"]?.environment?.["LOOPTRACE_JUDGE_TEMPERATURE"] ?? null).toBeNull();
  });

  it("publishes Postgres and the api on 127.0.0.1 by default", () => {
    const run = composeConfig("docker-compose.yaml", PASSWORD);
    expect(run.status, run.stderr).toBe(0);
    const { services } = run.project();
    expect(services["postgres"]?.ports?.map((p) => p.host_ip)).toEqual(["127.0.0.1"]);
    expect(services["api"]?.ports?.map((p) => p.host_ip)).toEqual(["127.0.0.1"]);
  });

  it("publishes on the address a variable names", () => {
    const run = composeConfig("docker-compose.yaml", {
      ...PASSWORD,
      LOOPTRACE_PG_BIND: "0.0.0.0",
      LOOPTRACE_API_BIND: "0.0.0.0",
    });
    expect(run.status, run.stderr).toBe(0);
    const { services } = run.project();
    expect(services["postgres"]?.ports?.map((p) => p.host_ip)).toEqual(["0.0.0.0"]);
    expect(services["api"]?.ports?.map((p) => p.host_ip)).toEqual(["0.0.0.0"]);
  });

  it("refuses to resolve without a database password", () => {
    const run = composeConfig("docker-compose.yaml", {});
    expect(run.status).not.toBe(0);
    expect(run.stderr).toContain("LOOPTRACE_PG_PASSWORD");
  });

  it("gives Postgres and the api the same password", () => {
    const run = composeConfig("docker-compose.yaml", PASSWORD);
    expect(run.status, run.stderr).toBe(0);
    const { services } = run.project();
    expect(services["postgres"]?.environment?.["POSTGRES_PASSWORD"]).toBe("test-password");
    expect(services["api"]?.environment?.["LOOPTRACE_PG_URI"]).toContain(":test-password@postgres:5432/");
  });
});

describe("docker-compose.edge.yaml", () => {
  it("publishes every port on 127.0.0.1", () => {
    const run = composeConfig("docker-compose.edge.yaml", {});
    expect(run.status, run.stderr).toBe(0);
    const published = Object.values(run.project().services).flatMap((s) => s.ports ?? []);
    expect(published.length).toBeGreaterThan(0);
    expect(published.map((p) => p.host_ip)).toEqual(published.map(() => "127.0.0.1"));
  });
});

import type {
  CostByPeriodResponse,
  NorthStarResponse,
  ToolStatsResponse,
  TraceCost,
  TraceListResponse,
  TraceTreeNode,
} from "./types.js";

/** Base URL of the M1 ingestion/read API. Override via `VITE_LOOPTRACE_API`. */
const BASE = import.meta.env["VITE_LOOPTRACE_API"] ?? "http://localhost:4318";

/** Thrown on a non-2xx API response so react-query surfaces an error state. */
export class ApiError extends Error {
  constructor(public readonly status: number) {
    super(`API request failed with status ${status}`);
    this.name = "ApiError";
  }
}

async function getJson<T>(path: string): Promise<T> {
  const res = await fetch(`${BASE}${path}`);
  if (!res.ok) throw new ApiError(res.status);
  return (await res.json()) as T;
}

/** List executions (traces) newest-first. */
export function listTraces(): Promise<TraceListResponse> {
  return getJson<TraceListResponse>("/v1/traces");
}

/** Fetch the reconstructed span tree for one trace. */
export function getTraceTree(traceId: string): Promise<TraceTreeNode> {
  return getJson<TraceTreeNode>(`/v1/traces/${encodeURIComponent(traceId)}`);
}

/** Fetch a trace's cost summary (M5). */
export function getTraceCost(traceId: string): Promise<TraceCost> {
  return getJson<TraceCost>(`/v1/traces/${encodeURIComponent(traceId)}/cost`);
}

/** Fetch day/week cost aggregation (M5). */
export function getCostByPeriod(
  period: "day" | "week",
): Promise<CostByPeriodResponse> {
  return getJson<CostByPeriodResponse>(`/v1/analytics/cost?period=${period}`);
}

/** Fetch per-tool operational stats (M6). */
export function getToolStats(): Promise<ToolStatsResponse> {
  return getJson<ToolStatsResponse>("/v1/analytics/tools");
}

/** Fetch the executions that called a given tool (M6 drill-down). */
export function getTracesForTool(toolName: string): Promise<TraceListResponse> {
  return getJson<TraceListResponse>(
    `/v1/analytics/tools/${encodeURIComponent(toolName)}/traces`,
  );
}

/** Fetch the north-star metrics: traces/day + replay-sessions/week (M8). */
export function getNorthStar(): Promise<NorthStarResponse> {
  return getJson<NorthStarResponse>("/v1/metrics/north-star");
}

/**
 * Record that a trace's replay was opened (M8 north-star). Fire-and-forget +
 * fail-soft (D3): a metrics ping must never degrade the replay UX, so any error
 * (network/5xx) is swallowed — the replay works from already-fetched data.
 */
export function recordReplaySession(traceId: string): void {
  void fetch(`${BASE}/v1/replay-sessions`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ traceId }),
  }).catch(() => {
    /* fail-soft: the replay does not depend on this metric ping */
  });
}

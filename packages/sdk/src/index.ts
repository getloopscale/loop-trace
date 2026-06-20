/**
 * looptrace-sdk — instrument a TS/Node agent in ≤10 lines; emit OTLP gen_ai
 * spans to LoopTrace. Thin facade over the OpenTelemetry JS SDK.
 */
export { initLoopTrace, type LoopTrace, type InitOptions } from "./sdk.js";
export { startAgent, recordToolCall, type AgentSpan } from "./agent-span.js";
export { GEN_AI } from "./attributes.js";

export const CODE_LIMITS = Object.freeze({
  sourceBytes: 32 * 1024, inputBytes: 64 * 1024, argumentBytes: 256 * 1024,
  quickJsBytes: 32 * 1024 * 1024, wasmBytes: 64 * 1024 * 1024, workerMb: 128,
  executionMs: 5000, wallMs: 60000, toolMs: 30000,
  calls: 32, reads: 4, steps: 10, workers: 4, hostCalls: 16,
  subjectActive: 2, controlsPerMinute: 30,
  toolResultBytes: 256 * 1024, intermediateBytes: 2 * 1024 * 1024,
  resultBytes: 64 * 1024, factBytes: 16 * 1024, planBytes: 256 * 1024,
  envelopeBytes: 96 * 1024, previewBytes: 8 * 1024, searchBytes: 128 * 1024,
  searchContracts: 3, searchCandidates: 10, depth: 32, nodes: 20000,
  planTtlMs: 15 * 60000, resultTtlMs: 30 * 86400000,
});
export class CodeModeError extends Error {
  readonly code: string;
  readonly phase?: string;
  readonly jsonIssue?: import("../../../shared/code-mode.ts").CodeJsonIssue;
  readonly schemaIssue?: import("../../../shared/code-mode.ts").CodeSchemaIssue;
  constructor(code: string, message: string = code, phase?: string, jsonIssue?: import("../../../shared/code-mode.ts").CodeJsonIssue, schemaIssue?: import("../../../shared/code-mode.ts").CodeSchemaIssue) { super(message); this.code = code; this.phase = phase; this.jsonIssue = jsonIssue; this.schemaIssue = schemaIssue; this.name = "CodeModeError"; }
}
/** Diagnostics contain only fixed reasons and ordinal positions, never keys/values. */
export function safeCodeJsonIssue(value: unknown): import("../../../shared/code-mode.ts").CodeJsonIssue | undefined {
  const issue = value as { reason?: unknown; path?: unknown } | null;
  if (!issue || typeof issue.reason !== "string" || !["undefined", "non_finite", "function", "symbol", "bigint", "non_plain_object", "cycle", "accessor", "sparse_array", "unsafe_key"].includes(issue.reason)
    || !Array.isArray(issue.path) || issue.path.length > 32 || !issue.path.every(index => Number.isSafeInteger(index) && index >= 0 && index <= 20000)) return undefined;
  return { reason: issue.reason as import("../../../shared/code-mode.ts").CodeJsonIssue["reason"], path: [...issue.path] };
}
/** Both HTTP control transports use the same public status semantics. */
export function codeHttpStatus(code: string) {
  if (["NOT_FOUND", "FORBIDDEN"].includes(code)) return 403;
  if (["RATE_LIMITED", "CAPACITY_EXCEEDED"].includes(code)) return 429;
  if (["CONFLICT", "VERSION_CONFLICT", "POLICY_CHANGED", "PLAN_EXPIRED", "PLAN_STATE_CHANGED", "STEP_STATE_CHANGED", "STEP_NOT_STARTABLE", "GENERATION_CHANGED", "CONFIRMATION_REQUIRED"].includes(code)) return 409;
  if (["INTERNAL", "GENERATION_UNAVAILABLE"].includes(code)) return 500;
  return 400;
}

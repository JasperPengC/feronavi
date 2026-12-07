export const AI_CALL_KINDS = [
  "CHAT",
  "EMBEDDING",
  "RETRIEVAL",
  "TOOL",
] as const;
export const AI_CALL_SOURCES = [
  "ASSISTANT",
  "KNOWLEDGE",
  "INDEX",
  "MODEL_TEST",
  "MCP",
] as const;
export const AI_CALL_STATUSES = [
  "RUNNING",
  "SUCCEEDED",
  "FAILED",
  "CANCELLED",
  "INTERRUPTED",
] as const;
export type AiCallKind = (typeof AI_CALL_KINDS)[number];
export type AiCallSource = (typeof AI_CALL_SOURCES)[number];
export type AiCallStatus = (typeof AI_CALL_STATUSES)[number];
export interface UsageValues {
  inputTokens: number | null;
  outputTokens: number | null;
  cachedInputTokens: number | null;
  totalTokens: number | null;
}
export interface AiCallOutcome extends UsageValues {
  status: Exclude<AiCallStatus, "RUNNING">;
  errorCode?: string;
  returnedModel?: string | null;
}
export interface ModelSnapshot {
  providerId: string | null;
  provider: string | null;
  endpointHost: string | null;
  model: string | null;
  revision: string | null;
  dimensions: number | null;
}
export const emptyAiUsage = (): UsageValues => ({
  inputTokens: null,
  outputTokens: null,
  cachedInputTokens: null,
  totalTokens: null,
});
export const usageCount = (v: unknown) =>
  typeof v === "number" && Number.isSafeInteger(v) && v >= 0 ? v : null;
export function normalizeAiUsage(
  raw: Record<string, unknown> = {},
): UsageValues {
  const details = raw.prompt_tokens_details ?? raw.input_tokens_details;
  const result = {
    inputTokens: usageCount(
      raw.inputTokens ?? raw.prompt_tokens ?? raw.input_tokens,
    ),
    outputTokens: usageCount(
      raw.outputTokens ?? raw.completion_tokens ?? raw.output_tokens,
    ),
    cachedInputTokens: usageCount(
      raw.cachedInputTokens ??
        (details && typeof details === "object"
          ? (details as Record<string, unknown>).cached_tokens
          : null),
    ),
    totalTokens: usageCount(raw.totalTokens ?? raw.total_tokens),
  };
  if (
    result.inputTokens !== null &&
    result.cachedInputTokens !== null &&
    result.cachedInputTokens > result.inputTokens
  )
    result.cachedInputTokens = null;
  return result;
}
export function modelSnapshot(config: {
  baseUrl: string;
  model: string;
  apiKey?: string;
  revision?: string | null;
  providerId?: string | null;
  provider?: string | null;
  dimensions?: number;
}): ModelSnapshot {
  let endpointHost: string | null = null;
  try {
    endpointHost = new URL(config.baseUrl).host;
  } catch {
    /* 配置验证由调用边界处理。 */
  }
  return {
    providerId: config.providerId ?? null,
    provider: config.provider ?? null,
    endpointHost,
    model: config.model,
    revision: config.revision ?? null,
    dimensions: config.dimensions ?? null,
  };
}
export function summarizeAiCalls(
  calls: readonly (Partial<UsageValues> & { kind: string; status: string })[],
) {
  const model = calls.filter(
    (c) => c.kind === "CHAT" || c.kind === "EMBEDDING",
  );
  const sum = (key: keyof UsageValues) => {
    const values = model
      .map((c) => usageCount(c[key]))
      .filter((n): n is number => n !== null);
    const total = values.reduce((a, b) => a + b, 0);
    return values.length && Number.isSafeInteger(total) ? total : null;
  };
  const incomplete = model.filter(c => usageCount(c.inputTokens) === null ||
    c.kind === "CHAT" && (usageCount(c.outputTokens) === null || usageCount(c.cachedInputTokens) === null));
  return {
    modelCalls: model.length,
    chatCalls: model.filter((c) => c.kind === "CHAT").length,
    embeddingCalls: model.filter((c) => c.kind === "EMBEDDING").length,
    retrievals: calls.filter((c) => c.kind === "RETRIEVAL").length,
    toolCalls: calls.filter((c) => c.kind === "TOOL").length,
    failed: calls.filter((c) =>
      ["FAILED", "CANCELLED", "INTERRUPTED"].includes(c.status),
    ).length,
    running: calls.filter((c) => c.status === "RUNNING").length,
    inputTokens: sum("inputTokens"),
    outputTokens: sum("outputTokens"),
    cachedInputTokens: sum("cachedInputTokens"),
    totalTokens: sum("totalTokens"),
    unknownTotalAttempts: model.filter(
      (c) => usageCount(c.totalTokens) === null,
    ).length,
    incompleteUsageFailedCalls: incomplete.filter(c => ["FAILED", "CANCELLED", "INTERRUPTED"].includes(c.status)).length,
    incompleteUsageRunningCalls: incomplete.filter(c => c.status === "RUNNING").length,
    incompleteUsageSucceededCalls: incomplete.filter(c => c.status === "SUCCEEDED").length,
  };
}
export interface AiCallView extends UsageValues, ModelSnapshot {
  id: string;
  memberId: string | null;
  requestId: string;
  kind: AiCallKind;
  source: AiCallSource;
  mode: "tools" | "code" | null;
  status: AiCallStatus;
  operation: string | null;
  errorCode: string | null;
  returnedModel: string | null;
  startedAt: string;
  finishedAt: string | null;
  durationMs: number | null;
}

export function aiCallsCsv(rows: readonly AiCallView[]) {
  const fields = [
    "startedAt",
    "source",
    "kind",
    "model",
    "revision",
    "endpointHost",
    "mode",
    "status",
    "inputTokens",
    "outputTokens",
    "cachedInputTokens",
    "totalTokens",
    "durationMs",
    "errorCode",
    "requestId",
  ] as const;
  const cell = (value: unknown) => {
    const text = value === null || value === undefined ? "" : String(value);
    const safe =
      typeof value === "string" && /^\s*[=+\-@\t\r]/u.test(text)
        ? `'${text}`
        : text;
    return `"${safe.replaceAll('"', '""')}"`;
  };
  return (
    "\uFEFF" +
    [
      fields.join(","),
      ...rows.map((row) => fields.map((key) => cell(row[key])).join(",")),
    ].join("\r\n") +
    "\r\n"
  );
}

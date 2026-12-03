export interface AssistantUsageAttempt {
  inputTokens: number | null;
  outputTokens: number | null;
  cachedInputTokens: number | null;
  totalTokens: number | null;
  outcome: "completed" | "failed";
}
export interface AssistantUsage {
  inputTokens: number | null;
  outputTokens: number | null;
  cachedInputTokens: number | null;
  totalTokens: number | null;
  available: boolean;
  complete: boolean;
  attempts: AssistantUsageAttempt[];
}
export const emptyUsageAttempt = (): AssistantUsageAttempt => ({ inputTokens: null, outputTokens: null, cachedInputTokens: null, totalTokens: null, outcome: "failed" });
const count = (value: unknown) => typeof value === "number" && Number.isSafeInteger(value) && value >= 0 ? value : null;
export function readProviderUsage(attempt: AssistantUsageAttempt, usage: Record<string, unknown>) {
  const details = usage.prompt_tokens_details as Record<string, unknown> | undefined;
  const fields = { inputTokens: count(usage.prompt_tokens ?? usage.input_tokens), outputTokens: count(usage.completion_tokens ?? usage.output_tokens),
    cachedInputTokens: count(details?.cached_tokens ?? (usage.input_tokens_details as Record<string, unknown> | undefined)?.cached_tokens), totalTokens: count(usage.total_tokens) };
  for (const key of Object.keys(fields) as (keyof typeof fields)[]) if (fields[key] !== null) attempt[key] = Math.max(attempt[key] ?? 0, fields[key]!);
  if (attempt.cachedInputTokens !== null && attempt.inputTokens !== null && attempt.cachedInputTokens > attempt.inputTokens) attempt.cachedInputTokens = null;
}
export function summarizeAssistantUsage(attempts: readonly AssistantUsageAttempt[]): AssistantUsage {
  const sum = (key: "inputTokens" | "outputTokens" | "cachedInputTokens" | "totalTokens") => {
    const known = attempts.map(attempt => attempt[key]).filter((value): value is number => value !== null);
    const total = known.reduce((total, value) => total + value, 0);
    return known.length && Number.isSafeInteger(total) ? total : null;
  };
  const inputTokens = sum("inputTokens"), outputTokens = sum("outputTokens"), cachedInputTokens = sum("cachedInputTokens"), totalTokens = sum("totalTokens");
  return { inputTokens, outputTokens, cachedInputTokens, totalTokens,
    available: [inputTokens, outputTokens, totalTokens].some(value => value !== null),
    complete: attempts.length > 0 && attempts.every(attempt => attempt.outcome === "completed" && attempt.inputTokens !== null && attempt.outputTokens !== null && attempt.totalTokens !== null),
    attempts: attempts.map(attempt => ({ ...attempt })) };
}

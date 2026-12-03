import { AsyncLocalStorage } from "node:async_hooks";
import { randomUUID } from "node:crypto";
import {
  beginAiCall,
  settleAiCall,
  type AiCallInput,
} from "./ai-usage.service.ts";
import {
  emptyAiUsage,
  modelSnapshot,
  type AiCallSource,
} from "../../shared/ai-usage.ts";
import type { AssistantUsageAttempt } from "../../shared/assistant-usage.ts";
export interface MeteringContext {
  source: AiCallSource;
  mode: "tools" | "code" | null;
  requestId: string;
  memberId: string;
}
const context = new AsyncLocalStorage<MeteringContext>();
export const withAiMetering = <T>(
  value: MeteringContext,
  run: () => Promise<T>,
) => context.run(value, run);
export const currentAiMetering = () => context.getStore();
export async function beginModelAttempt(input: AiCallInput) {
  const id = await beginAiCall(input);
  return async (
    attempt: AssistantUsageAttempt & {
      cancelled: boolean;
      returnedModel?: string;
    },
  ) =>
    settleAiCall(id, {
      ...attempt,
      status: attempt.cancelled
        ? "CANCELLED"
        : attempt.outcome === "completed"
          ? "SUCCEEDED"
          : "FAILED",
      returnedModel: attempt.returnedModel,
      errorCode:
        attempt.outcome === "failed" ? "PROVIDER_REQUEST_FAILED" : undefined,
    });
}
export async function withToolMetering<T>(
  memberId: string,
  mode: "tools" | "code",
  operation: string,
  run: () => Promise<T>,
  failed: (value: T) => boolean = () => false,
): Promise<T> {
  const value = {
    source: "MCP" as const,
    mode,
    requestId: randomUUID(),
    memberId,
  };
  const id = await beginAiCall({
    ...value,
    kind: "TOOL",
    snapshot: modelSnapshot({ baseUrl: "", model: "" }),
    operation,
  });
  let status: "SUCCEEDED" | "FAILED" = "FAILED";
  try {
    const result = await withAiMetering(value, run);
    status = failed(result) ? "FAILED" : "SUCCEEDED";
    return result;
  } finally {
    await settleAiCall(id, {
      ...emptyAiUsage(),
      status,
      errorCode: status === "FAILED" ? "TOOL_FAILED" : undefined,
    });
  }
}

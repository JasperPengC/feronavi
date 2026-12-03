import { safeOutboundFetch } from "../lib/safe-fetch.ts";
import {
  readEffectiveModel,
  type EffectiveEmbeddingConfig,
} from "./ai-effective-config.service.ts";
import { beginAiCall, settleAiCall } from "./ai-usage.service.ts";
import {
  emptyAiUsage,
  modelSnapshot,
  normalizeAiUsage,
  type AiCallSource,
} from "../../shared/ai-usage.ts";
import { currentAiMetering } from "./ai-metering.ts";
export interface EmbedResult {
  ok: boolean;
  vectors?: number[][];
  reason?: string;
  tokens?: number | null;
}
export async function embed(
  texts: string[],
  opts: {
    config?: EffectiveEmbeddingConfig | null;
    memberId?: string | null;
    source?: AiCallSource;
    fetchImpl?: typeof fetch;
  } = {},
): Promise<EmbedResult> {
  const cfg =
    opts.config === undefined
      ? ((await readEffectiveModel(
          "embedding",
        )) as EffectiveEmbeddingConfig | null)
      : opts.config;
  if (!cfg) return { ok: false, reason: "未配置 AI（BYOK）" };
  if (!texts.length) return { ok: true, vectors: [], tokens: 0 };
  const context = currentAiMetering();
  const id = await beginAiCall({
    memberId: opts.memberId ?? context?.memberId ?? null,
    requestId: context?.requestId,
    kind: "EMBEDDING",
    source: opts.source ?? context?.source ?? "KNOWLEDGE",
    mode: context?.mode,
    snapshot: modelSnapshot(cfg),
  });
  let usage = emptyAiUsage(),
    status: "SUCCEEDED" | "FAILED" = "FAILED",
    errorCode = "EMBEDDING_FAILED",
    returnedModel: string | null = null;
  try {
    const response = await safeOutboundFetch(
      `${cfg.baseUrl.replace(/\/+$/u, "")}/embeddings`,
      {
        method: "POST",
        headers: {
          "content-type": "application/json",
          ...(cfg.apiKey ? { authorization: `Bearer ${cfg.apiKey}` } : {}),
        },
        body: JSON.stringify({ model: cfg.model, input: texts }),
        signal: AbortSignal.timeout(30000),
      },
      opts.fetchImpl,
    );
    if (!response.ok) {
      await response.body?.cancel();
      errorCode = `UPSTREAM_HTTP_${response.status}`;
      return { ok: false, reason: `模型服务返回 ${response.status}` };
    }
    const body = (await response.json()) as {
      data?: { embedding?: unknown }[];
      usage?: Record<string, unknown>;
      model?: string;
    };
    usage = normalizeAiUsage(body.usage);
    returnedModel = typeof body.model === "string" ? body.model : null;
    const vectors = body.data?.map((row) => row.embedding);
    if (!vectors || vectors.length !== texts.length)
      return { ok: false, reason: "模型返回的向量条数与输入不一致" };
    for (const vector of vectors) {
      if (!Array.isArray(vector) || vector.length !== 1024) {
        errorCode = "EMBEDDING_DIMENSIONS";
        return {
          ok: false,
          reason: Array.isArray(vector)
            ? `模型返回 ${vector.length} 维向量，与库内 vector(1024) 不一致`
            : "模型未返回有效向量数组",
        };
      }
      if (!vector.every((v) => typeof v === "number" && Number.isFinite(v))) {
        errorCode = "EMBEDDING_VALUES";
        return { ok: false, reason: "模型返回的向量含无效数值" };
      }
    }
    status = "SUCCEEDED";
    return {
      ok: true,
      vectors: vectors as number[][],
      tokens: usage.totalTokens,
    };
  } catch (error) {
    errorCode =
      error instanceof Error && error.name === "TimeoutError"
        ? "UPSTREAM_TIMEOUT"
        : "UPSTREAM_UNAVAILABLE";
    return {
      ok: false,
      reason:
        errorCode === "UPSTREAM_TIMEOUT"
          ? "向量模型调用超时"
          : "向量模型调用失败",
    };
  } finally {
    await settleAiCall(id, {
      ...usage,
      status,
      errorCode: status === "FAILED" ? errorCode : undefined,
      returnedModel,
    });
  }
}

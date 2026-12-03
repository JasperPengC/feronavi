import { createHash } from "node:crypto";
import { inArray } from "drizzle-orm";
import { db } from "../../db/index.ts";
import { setting } from "../../db/schema.ts";
import { decryptSecret } from "./crypto.service.ts";
import { DomainError } from "../../shared/errors.ts";
export interface EffectiveModelConfig {
  baseUrl: string;
  model: string;
  apiKey: string;
  revision: string;
  providerId: string | null;
  provider: string | null;
}
export interface EffectiveEmbeddingConfig extends EffectiveModelConfig {
  dimensions: number;
  generation: number;
  space: string;
}
/** 单条查询固定配置与活动代；模型网络请求期间不持有数据库事务。 */
export async function readEffectiveModel(
  kind: "chat" | "embedding",
): Promise<EffectiveModelConfig | EffectiveEmbeddingConfig | null> {
  const keys =
    kind === "chat"
      ? ["ai.chatBaseUrl", "ai.chatModel", "ai.chatApiKey", "ai.chatIdentity"]
      : [
          "ai.enabled",
          "ai.baseUrl",
          "ai.model",
          "ai.apiKey",
          "ai.dimensions",
          "ai.embeddingIdentity",
          "knowledge.active_generation",
          "knowledge.embedding_space",
        ];
  const rows = await db
    .select()
    .from(setting)
    .where(inArray(setting.key, keys));
  const values = new Map(
    rows.map((row) => [
      row.key,
      row.isSecret && typeof row.value === "string"
        ? decryptSecret(row.value)
        : row.value,
    ]),
  );
  const baseUrl = values.get(kind === "chat" ? "ai.chatBaseUrl" : "ai.baseUrl"),
    model = values.get(kind === "chat" ? "ai.chatModel" : "ai.model");
  if (
    (kind === "embedding" && values.get("ai.enabled") === false) ||
    typeof baseUrl !== "string" ||
    !baseUrl ||
    typeof model !== "string" ||
    !model
  )
    return null;
  const key = values.get(kind === "chat" ? "ai.chatApiKey" : "ai.apiKey");
  const identity = values.get(
    kind === "chat" ? "ai.chatIdentity" : "ai.embeddingIdentity",
  ) as
    { providerId?: string; provider?: string; revision?: string } | undefined;
  const revision =
    identity?.revision ??
    createHash("sha256")
      .update(
        JSON.stringify(
          rows
            .filter((r) => !r.key.startsWith("knowledge."))
            .sort((a, b) => a.key.localeCompare(b.key))
            .map((r) => [r.key, r.updatedAt]),
        ),
      )
      .digest("hex");
  const config = {
    baseUrl,
    model,
    apiKey: typeof key === "string" ? key : "",
    revision,
    providerId: identity?.providerId ?? null,
    provider: identity?.provider ?? null,
  };
  if (kind === "chat") return config;
  const dimensions = Number(values.get("ai.dimensions") ?? 1024);
  if (dimensions !== 1024)
    throw new DomainError(
      "VALIDATION",
      `embedding 维度必须是 1024（当前配置为 ${dimensions}）`,
      { dimensions },
    );
  return {
    ...config,
    dimensions,
    generation: Number(values.get("knowledge.active_generation") ?? 1),
    space: String(values.get("knowledge.embedding_space") ?? `${model}-1024`),
  };
}

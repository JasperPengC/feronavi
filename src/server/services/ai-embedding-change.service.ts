import {
  createHash,
  randomBytes,
  randomUUID,
  timingSafeEqual,
} from "node:crypto";
import { eq, asc } from "drizzle-orm";
import { sql, db } from "../../db/index.ts";
import { aiProviderConfig } from "../../db/schema.ts";
import { DomainError, forbidden } from "../../shared/errors.ts";
import {
  providerMutationSchema,
  type ProviderMutation,
} from "../../shared/ai-provider-change.ts";
import { encryptSecret, decryptSecret } from "./crypto.service.ts";
import { assertAiConfigure } from "./ai-usage-query.service.ts";
import {
  readEffectiveModel,
  type EffectiveEmbeddingConfig,
} from "./ai-effective-config.service.ts";
import { assertSafeOutboundUrl } from "../lib/url-safety.ts";
import { assertAiCredentialDestination } from "./ai-credential-destination.ts";
import { enqueue } from "./job.service.ts";
import type { Actor } from "../permission/actor.ts";
const hash = (value: string) =>
  createHash("sha256").update(value).digest("hex");
export interface EmbeddingCandidate {
  mutation: ProviderMutation;
  config: EffectiveEmbeddingConfig | null;
  reuseGeneration?: number;
}
export async function embeddingConfigFingerprint() {
  const providers =
    await sql`select id,provider,base_url,model,embedding_model,api_key_encrypted,purpose,is_default,is_active from ai_provider_config order by id`;
  const settings =
    await sql`select key,value from setting where key in ('ai.enabled','ai.baseUrl','ai.model','ai.apiKey','ai.dimensions','ai.embeddingIdentity','knowledge.embedding_space') order by key`;
  return hash(JSON.stringify({ providers, settings }));
}
async function candidateFor(
  mutation: ProviderMutation,
): Promise<EffectiveEmbeddingConfig | null> {
  let row: Record<string, unknown>;
  if (mutation.action === "create") {
    if (mutation.input.purpose === "LLM")
      throw new DomainError("VALIDATION", "对话配置不需要重建向量索引", null);
    const existing =
      await sql`select id from ai_provider_config where is_default and purpose=${mutation.input.purpose ?? "BOTH"} limit 1`;
    if (existing.length)
      throw new DomainError(
        "VALIDATION",
        "先保存候选供应商，再通过设为默认切换",
        null,
      );
    row = {
      ...mutation.input,
      embeddingModel: mutation.input.embeddingModel,
      isActive: true,
    };
  } else {
    const cur = (
      await db
        .select()
        .from(aiProviderConfig)
        .where(eq(aiProviderConfig.id, mutation.id))
        .limit(1)
    )[0];
    if (!cur) throw forbidden();
    if (mutation.action === "rebuild") {
      const active = await readEffectiveModel("embedding");
      const apiKey = cur.apiKeyEncrypted
        ? decryptSecret(cur.apiKeyEncrypted)
        : "";
      if (
        !active ||
        active.model !== cur.embeddingModel ||
        active.baseUrl !== cur.baseUrl ||
        active.apiKey !== apiKey
      )
        throw new DomainError(
          "CONFLICT",
          "该配置当前未生效，请先通过设为默认切换",
          null,
        );
    }
    if (cur.purpose === "LLM" && mutation.action !== "update")
      throw new DomainError("VALIDATION", "该配置不提供向量模型", null);
    if (mutation.action === "delete") {
      if (!cur.isDefault)
        throw new DomainError("VALIDATION", "非生效供应商不需要重建", null);
      const next = (
        await db
          .select()
          .from(aiProviderConfig)
          .where(eq(aiProviderConfig.purpose, cur.purpose))
          .orderBy(asc(aiProviderConfig.id))
      ).find((p) => p.id !== cur.id && p.isActive);
      if (!next) return null;
      row = {
        ...next,
        apiKey: next.apiKeyEncrypted ? decryptSecret(next.apiKeyEncrypted) : "",
      };
    } else {
      if (mutation.action !== "default" && !cur.isDefault)
        throw new DomainError("VALIDATION", "请先设为默认，再重建索引", null);
      if (mutation.action === "update") assertAiCredentialDestination(cur, mutation.patch.baseUrl, mutation.patch.apiKey);
      row = {
        ...cur,
        apiKey: cur.apiKeyEncrypted ? decryptSecret(cur.apiKeyEncrypted) : "",
        ...(mutation.action === "update" ? mutation.patch : {}),
      };
      if (row.purpose === "LLM" || row.isActive === false) return null;
    }
  }
  if (row.isActive === false) return null;
  const baseUrl = String(row.baseUrl).replace(/\/+$/u, "");
  await assertSafeOutboundUrl(baseUrl);
  const apiKey = typeof row.apiKey === "string" ? row.apiKey : "";
  if (row.provider === "OPENAI_COMPAT" && !apiKey)
    throw new DomainError(
      "VALIDATION",
      "OpenAI 兼容供应商必须提供 API Key",
      null,
    );
  return {
    baseUrl,
    apiKey,
    model: String(row.embeddingModel),
    dimensions: 1024,
    providerId: typeof row.id === "string" ? row.id : null,
    provider: String(row.provider),
    revision: "",
    generation: 0,
    space: "",
  };
}
function view(row: Record<string, unknown>) {
  return {
    id: String(row.id),
    status: String(row.status),
    sourceModel: row.source_model as string | null,
    targetModel: String(row.target_model),
    sourceRevision: row.source_revision as string | null,
    targetRevision: String(row.target_revision),
    total: Number(row.total),
    processed: Number(row.processed),
    jobId: row.job_id as string | null,
    errorCode: row.error_code as string | null,
    createdAt: new Date(row.created_at as string).toISOString(),
    expiresAt: new Date(row.expires_at as string).toISOString(),
  };
}
export async function previewEmbeddingChange(actor: Actor, input: unknown) {
  assertAiConfigure(actor);
  const mutation = providerMutationSchema.parse(input);
  const before = await embeddingConfigFingerprint(),
    config = await candidateFor(mutation),
    current = await readEffectiveModel("embedding");
  const [counts] =
    await sql`select (select count(*)::int from page where kind='DOCUMENT' and deleted_at is null and current_revision_id is not null and not exists(select 1 from archived_page a where a.id=page.id)) pages,(select count(*)::int from page_chunk) chunks`;
  const { pages, chunks } = counts!;
  if (before !== (await embeddingConfigFingerprint()))
    throw new DomainError("CONFLICT", "配置刚刚变化，请重新预览", null);
  const revision = randomUUID(),
    id = randomUUID(),
    token = randomBytes(32).toString("base64url");
  if (config) {
    config.revision = revision;
    config.space = `embedding:${revision}`;
  }
  const candidate: EmbeddingCandidate = { mutation, config };
  const [row] =
    await sql`insert into ai_embedding_change(id,actor_id,token_hash,base_hash,candidate_encrypted,target_model,source_model,source_revision,target_revision,total,expires_at)
 values(${id},${actor.memberId},${hash(token)},${before},${encryptSecret(JSON.stringify(candidate))},${config?.model ?? "停用向量模型"},${current?.model ?? null},${current?.revision ?? null},${revision},${pages},now()+interval '10 minutes') returning *`;
  return {
    ...view(row!),
    token,
    documents: pages,
    chunks,
    dimensions: config?.dimensions ?? null,
    targetHost: config ? new URL(config.baseUrl).host : null,
    rebuildRequired: config !== null,
  };
}
export async function confirmEmbeddingChange(
  actor: Actor,
  id: string,
  input: { token: string; acknowledged: boolean; modelName: string },
) {
  assertAiConfigure(actor);
  return db.transaction(async () => {
    await sql`select pg_advisory_xact_lock(hashtextextended('feronavi.ai-embedding-change',0))`;
    const [row] =
      await sql`select * from ai_embedding_change where id=${id} for update`;
    if (!row || row.actor_id !== actor.memberId) throw forbidden();
    const supplied = Buffer.from(hash(input.token)),
      stored = Buffer.from(row.token_hash);
    if (
      !input.acknowledged ||
      input.modelName !== row.target_model ||
      supplied.length !== stored.length ||
      !timingSafeEqual(supplied, stored)
    )
      throw new DomainError("CONFLICT", "确认信息不匹配，请重新预览", null);
    if (row.status !== "PREVIEW") return view(row);
    if (
      new Date(row.expires_at).getTime() <= Date.now() ||
      row.base_hash !== (await embeddingConfigFingerprint())
    )
      throw new DomainError(
        "CONFLICT",
        "确认已过期或配置已变化，请重新预览",
        null,
      );
    const active =
      await sql`select id from ai_embedding_change where status in ('PENDING','RUNNING') limit 1`;
    if (active.length)
      throw new DomainError("CONFLICT", "已有向量模型变更正在执行", null);
    const job = await enqueue({
      kind: "ai.embedding-rebuild",
      payload: { changeId: id },
      dedupeKey: `ai.embedding:${id}`,
      maxAttempts: 1,
    });
    if (!job) throw new DomainError("CONFLICT", "无法创建重建任务", null);
    const [updated] =
      await sql`update ai_embedding_change set status='PENDING',job_id=${job.id},updated_at=now() where id=${id} returning *`;
    return view(updated!);
  });
}
export async function listEmbeddingChanges(actor: Actor) {
  assertAiConfigure(actor);
  return (
    await sql`select * from ai_embedding_change where status<>'PREVIEW' order by created_at desc limit 30`
  ).map(view);
}
export async function cancelEmbeddingChange(actor: Actor, id: string) {
  assertAiConfigure(actor);
  const [row] =
    await sql`update ai_embedding_change set status='CANCELLED',updated_at=now(),finished_at=now() where id=${id} and status in ('PREVIEW','PENDING','RUNNING') returning id`;
  if (!row) throw new DomainError("CONFLICT", "任务已结束或不存在", null);
  return { ok: true };
}
export async function recoverEmbeddingChanges() {
  await sql`update ai_embedding_change c set status='FAILED',error_code='PROCESS_INTERRUPTED',updated_at=now(),finished_at=now() where c.status in ('PENDING','RUNNING') and not exists(select 1 from job j where j.id=c.job_id and j.status in ('PENDING','RUNNING'))`;
}

/** 重试仍需新预览和双确认，仅复用同候选版本已经完整验证的页。 */
export async function previewEmbeddingRetry(actor: Actor, id: string) {
  assertAiConfigure(actor);
  const [old] =
    await sql`select * from ai_embedding_change where id=${id} and status in ('FAILED','CANCELLED')`;
  if (!old)
    throw new DomainError("CONFLICT", "只有失败或取消的任务可以重新预览", null);
  if (old.base_hash !== (await embeddingConfigFingerprint()))
    throw new DomainError(
      "CONFLICT",
      "当前配置已变化，请重新选择目标模型",
      null,
    );
  const token = randomBytes(32).toString("base64url"),
    nextId = randomUUID();
  const candidate = JSON.parse(
    decryptSecret(old.candidate_encrypted),
  ) as EmbeddingCandidate;
  if (old.generation !== null)
    candidate.reuseGeneration = Number(old.generation);
  const [row] =
    await sql`insert into ai_embedding_change(id,actor_id,token_hash,base_hash,candidate_encrypted,target_model,source_model,source_revision,target_revision,total,expires_at)
 values(${nextId},${actor.memberId},${hash(token)},${old.base_hash},${encryptSecret(JSON.stringify(candidate))},${old.target_model},${old.source_model},${old.source_revision},${old.target_revision},${old.total},now()+interval '10 minutes') returning *`;
  const [counts] =
    await sql`select count(*)::int n from page_chunk where generation=${old.generation}`;
  return {
    ...view(row!),
    token,
    documents: Number(old.total),
    chunks: Number(counts!.n),
    dimensions: candidate.config?.dimensions ?? null,
    targetHost: candidate.config
      ? new URL(candidate.config.baseUrl).host
      : null,
    rebuildRequired: candidate.config !== null,
  };
}

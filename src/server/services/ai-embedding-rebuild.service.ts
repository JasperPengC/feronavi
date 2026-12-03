import { DomainError } from "../../shared/errors.ts";
import { sql, db } from "../../db/index.ts";
import { decryptSecret } from "./crypto.service.ts";
import { loadActor } from "../auth/actor-loader.ts";
import { assertAiConfigure } from "./ai-usage-query.service.ts";
import {
  embeddingConfigFingerprint,
  type EmbeddingCandidate,
} from "./ai-embedding-change.service.ts";
import {
  withKnowledgeIndexLock,
  reindexPage,
  activeGeneration,
} from "./knowledge.service.ts";
import { embed } from "./ai-embedding.service.ts";
import { withEmbeddingApproval } from "./ai-embedding-approval.ts";
import {
  readEffectiveModel,
  type EffectiveEmbeddingConfig,
} from "./ai-effective-config.service.ts";
import * as ai from "./ai-config.service.ts";
import type { JobRow } from "./job.service.ts";
import type { Actor } from "../permission/actor.ts";
const currentPages = () =>
  sql<
    { id: string; current_revision_id: string }[]
  >`select id,current_revision_id from page where kind='DOCUMENT' and deleted_at is null and current_revision_id is not null and not exists(select 1 from archived_page a where a.id=page.id) order by id`;
async function apply(actor: Actor, candidate: EmbeddingCandidate) {
  return withEmbeddingApproval(async () => {
    const m = candidate.mutation;
    if (m.action === "create") return ai.createProvider(actor, m.input);
    if (m.action === "update") return ai.updateProvider(actor, m.id, m.patch);
    if (m.action === "default") return ai.setDefaultProvider(actor, m.id);
    if (m.action === "delete") {
      await ai.deleteProvider(actor, m.id);
      return null;
    }
    return null;
  });
}
export async function runEmbeddingChange(
  id: string,
  jobId: string,
  lease: Pick<JobRow, "lockedBy" | "attempts">,
  dependencies?: {
    probe: (
      config: EffectiveEmbeddingConfig,
    ) => Promise<{ ok: boolean; reason?: string }>;
  },
): Promise<void> {
  try {
    await withKnowledgeIndexLock(async () => {
      const [record] =
        await sql`select * from ai_embedding_change where id=${id}`;
      if (
        !record ||
        record.job_id !== jobId ||
        record.status === "SUCCEEDED" ||
        record.status === "CANCELLED"
      )
        return;
      if (!["PENDING", "RUNNING"].includes(record.status)) return;
      const [owner] =
        await sql`select status,locked_by,attempts from job where id=${jobId}`;
      if (
        !owner ||
        owner.status !== "RUNNING" ||
        !lease.lockedBy ||
        owner.locked_by !== lease.lockedBy ||
        Number(owner.attempts) !== lease.attempts
      )
        throw Error("JOB_INTERRUPTED");
      const actor = await loadActor(record.actor_id);
      if (!actor) throw Error("ACTOR_UNAVAILABLE");
      assertAiConfigure(actor);
      if (record.base_hash !== (await embeddingConfigFingerprint()))
        throw Error("CONFIGURATION_CHANGED");
      const candidate = JSON.parse(
        decryptSecret(record.candidate_encrypted),
      ) as EmbeddingCandidate;
      const [latest] =
        await sql`select coalesce(max(generation),0)::int n from index_job`;
      const generation =
        record.generation ??
        Math.max(Number(latest!.n), await activeGeneration()) + 1;
      if (candidate.config) candidate.config.generation = generation;
      await sql`update ai_embedding_change set status='RUNNING',generation=${generation},updated_at=now() where id=${id} and status in ('PENDING','RUNNING')`;
      const check = async () => {
        const [live] =
          await sql`select status,job_id from ai_embedding_change where id=${id}`;
        if (live?.status !== "RUNNING" || live.job_id !== jobId)
          throw Error("CHANGE_CANCELLED");
        const [job] =
          await sql`select status,locked_by,attempts from job where id=${jobId}`;
        if (
          !job ||
          job.status !== "RUNNING" ||
          !lease.lockedBy ||
          job.locked_by !== lease.lockedBy ||
          Number(job.attempts) !== lease.attempts
        )
          throw Error("JOB_INTERRUPTED");
        const current = await loadActor(record.actor_id);
        if (!current) throw Error("ACTOR_UNAVAILABLE");
        assertAiConfigure(current);
        if (record.base_hash !== (await embeddingConfigFingerprint()))
          throw Error("CONFIGURATION_CHANGED");
      };
      await check();
      if (candidate.config) {
        const probe = await (
          dependencies?.probe ??
          ((config) =>
            embed(["Feronavi vector model verification"], {
              config,
              memberId: actor.memberId,
              source: "MODEL_TEST",
            }))
        )(candidate.config);
        if (!probe.ok) throw Error("MODEL_VALIDATION_FAILED");
      }
      const built = new Map<string, string>();
      if (candidate.config) {
        const reuseGeneration = candidate.reuseGeneration ?? generation;
        const complete =
          await sql`select c.page_id,c.revision_id,j.total from page_chunk c
    join chunk_embedding e on e.chunk_id=c.id and e.model=${candidate.config.space}
    join index_job j on j.page_id=c.page_id and j.generation=c.generation and j.status='SUCCEEDED' and j.failed=0 and j.error_message is null
    where c.generation=${reuseGeneration} group by c.page_id,c.revision_id,j.total
    having count(*)=j.total and count(*)=(select count(*) from page_chunk p where p.page_id=c.page_id and p.generation=${reuseGeneration})`;
        for (const p of complete) {
          await check();
          if (reuseGeneration !== generation)
            await db.transaction(async () => {
              // 新代复用已验证的同空间向量，不能重新激活低于当前活动代的旧候选。
              await sql`with prepared as materialized (
              select c.*,gen_random_uuid() new_id from page_chunk c where c.page_id=${p.page_id} and c.generation=${reuseGeneration}
            ), inserted as (
              insert into page_chunk(id,page_id,revision_id,heading_path,content,token_count,content_hash,generation)
              select new_id,page_id,revision_id,heading_path,content,token_count,content_hash,${generation} from prepared returning id
            ) insert into chunk_embedding(chunk_id,model,vector)
              select c.new_id,e.model,e.vector from prepared c join inserted i on i.id=c.new_id join chunk_embedding e on e.chunk_id=c.id and e.model=${candidate.config!.space}`;
              await sql`insert into index_job(page_id,mode,status,total,processed,failed,generation,started_at,finished_at)
              values(${p.page_id},'FULL','SUCCEEDED',${p.total},${p.total},0,${generation},now(),now())`;
            });
          built.set(p.page_id, p.revision_id);
        }
      }
      let activated = false;
      for (let pass = 0; pass < 4 && !activated; pass++) {
        const pages = await currentPages();
        await sql`update ai_embedding_change set total=${pages.length},updated_at=now() where id=${id}`;
        if (candidate.config)
          for (const page of pages) {
            await check();
            if (built.get(page.id) === page.current_revision_id) continue;
            // 相同代内的重做先清除该候选页，不能让已失效的正文混入新代。
            await sql`delete from page_chunk where page_id=${page.id} and generation=${generation}`;
            await sql`delete from index_job where page_id=${page.id} and generation=${generation} and activated_at is null`;
            const result = await reindexPage(actor, page.id, "FULL", {
              generation,
              activate: false,
              config: candidate.config,
              beforeEmbedding: check,
            }).catch(async (error) => {
              if (
                error instanceof DomainError &&
                error.code === "NOT_FOUND" &&
                !(await currentPages()).some(
                  (current) => current.id === page.id,
                )
              )
                return null;
              throw error;
            });
            if (!result) {
              built.delete(page.id);
              continue;
            }
            if (
              result.failed ||
              result.embedded !== result.total ||
              result.embedReason
            )
              throw Error("PAGE_EMBEDDING_FAILED");
            built.set(page.id, result.revisionId);
            await sql`update ai_embedding_change set processed=${built.size},updated_at=now() where id=${id} and status='RUNNING'`;
          }
        await check();
        activated = await db.transaction(async () => {
          // 最终短事务阻止正文/目录变化穿过校验与生效边界，不持锁等待模型。
          await sql`lock table page in share mode`;
          await sql`lock table ai_provider_config,setting in share row exclusive mode`;
          await sql`select id from job where id=${jobId} for update`;
          await check();
          const [live] =
            await sql`select status,job_id from ai_embedding_change where id=${id} for update`;
          if (live?.status !== "RUNNING" || live.job_id !== jobId)
            throw Error("CHANGE_CANCELLED");
          if (record.base_hash !== (await embeddingConfigFingerprint()))
            throw Error("CONFIGURATION_CHANGED");
          const pagesNow = await currentPages();
          if (
            candidate.config &&
            pagesNow.some((p) => built.get(p.id) !== p.current_revision_id)
          )
            return false;
          await sql`delete from page_chunk where generation=${generation} and page_id not in (select id from page where kind='DOCUMENT' and deleted_at is null and current_revision_id is not null and not exists(select 1 from archived_page a where a.id=page.id))`;
          const provider = await apply(actor, candidate);
          const applied = await readEffectiveModel("embedding");
          if (
            candidate.config
              ? !applied ||
                applied.baseUrl !== candidate.config.baseUrl ||
                applied.model !== candidate.config.model ||
                applied.apiKey !== candidate.config.apiKey
              : applied !== null
          )
            throw Error("TARGET_CONFIGURATION_MISMATCH");
          if (candidate.config) {
            const cfg = candidate.config;
            const identity = {
              revision: cfg.revision,
              providerId: provider?.id ?? cfg.providerId,
              provider: cfg.provider,
            };
            if (identity.providerId)
              await sql`update ai_provider_config set embedding_revision=${cfg.revision} where id=${identity.providerId}`;
            // apply写配置与新代激活共用本事务，检索用单次查询固定两者。
            await sql`insert into setting(key,value,is_secret) values ('ai.embeddingIdentity',${JSON.stringify(identity)}::jsonb,false),('knowledge.embedding_space',${JSON.stringify(cfg.space)}::jsonb,false),('knowledge.active_generation',${JSON.stringify(generation)}::jsonb,false)
      on conflict(key) do update set value=excluded.value,updated_at=now()`;
            await sql`update index_job set activated_at=now() where generation=${generation} and status='SUCCEEDED'`;
          }
          await sql`update ai_embedding_change set status='SUCCEEDED',processed=${pagesNow.length},total=${pagesNow.length},updated_at=now(),finished_at=now(),error_code=null where id=${id}`;
          return true;
        });
      }
      if (!activated) throw Error("DOCUMENTS_CHANGED");
    });
  } catch (error) {
    const code =
      error instanceof Error && /^[A-Z_]{1,80}$/u.test(error.message)
        ? error.message
        : "REBUILD_FAILED";
    await sql`update ai_embedding_change set status='FAILED',error_code=${code},updated_at=now(),finished_at=now() where id=${id} and status in ('PENDING','RUNNING') and job_id=${jobId} and exists(select 1 from job j where j.id=${jobId} and j.status='RUNNING' and j.locked_by=${lease.lockedBy} and j.attempts=${lease.attempts})`;
    throw new Error(`向量索引重建失败（${code}）；原配置和原索引仍在使用`, {
      cause: error,
    });
  }
}

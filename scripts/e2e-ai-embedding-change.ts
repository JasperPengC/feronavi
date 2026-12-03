import "./_env.ts";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { eq } from "drizzle-orm";
import { db, sql } from "../src/db/index.ts";
import {
  member,
  role,
  roleAssignment,
  page,
  pageRevision,
} from "../src/db/schema.ts";
import { loadActor } from "../src/server/auth/actor-loader.ts";
import * as ai from "../src/server/services/ai-config.service.ts";
import * as change from "../src/server/services/ai-embedding-change.service.ts";
import { runEmbeddingChange } from "../src/server/services/ai-embedding-rebuild.service.ts";
import { createProject } from "../src/server/services/project.service.ts";
import { createPage } from "../src/server/services/wiki.service.ts";
import {
  reindexPage,
  searchKnowledge,
} from "../src/server/services/knowledge.service.ts";
import { loadAiConfig } from "../src/server/services/knowledge.service.ts";
const [m] = await db
  .insert(member)
  .values({
    username: `switch-${randomUUID()}`,
    name: "索引变更验收",
    passwordHash: "no-login",
    status: "ACTIVE",
  })
  .returning();
const [r] = await db.select().from(role).where(eq(role.key, "ADMIN"));
await db
  .insert(roleAssignment)
  .values({ memberId: m!.id, roleId: r!.id, scopeType: "ORG", scopeId: null });
const actor = (await loadActor(m!.id))!;
const originalFetch = globalThis.fetch;
let initialMigration = true;
let failedPage = false,
  countB = 0;
let onVector:
  ((body: { model: string; input: string[] }) => Promise<void>) | null = null;
let outbound = 0;
globalThis.fetch = async (_url, init) => {
  const body = JSON.parse(String(init?.body)) as {
    model: string;
    input: string[];
  };
  outbound++;
  await onVector?.(body);
  if (
    initialMigration &&
    body.model === "vector-b" &&
    body.input[0]?.includes("部署手册") &&
    !onVector
  ) {
    countB++;
    const old = await searchKnowledge(actor, projectId, "部署");
    assert.equal(old.mode, "vector");
    assert.equal((await loadAiConfig())!.model, "vector-a");
    if (countB === 2 && failedPage) return new Response("{}", { status: 503 });
  }
  return Response.json({
    model: body.model,
    data: body.input.map(() => ({ embedding: Array(1024).fill(0.1) })),
    usage: { prompt_tokens: 7, total_tokens: 7 },
  });
};
let projectId = "";
const run = async (
  id: string,
  jobId: string,
  dependencies?: Parameters<typeof runEmbeddingChange>[3],
) => {
  const [job] =
    await sql`update job set status='RUNNING',locked_by='embedding-test',attempts=1,locked_at=now() where id=${jobId} returning *`;
  await runEmbeddingChange(
    id,
    jobId,
    { lockedBy: job!.locked_by, attempts: job!.attempts },
    dependencies,
  );
};
try {
  // 首次配置也必须经过预览，不能让新配置绕过确认。
  const mutation = {
    action: "create" as const,
    input: {
      provider: "OLLAMA",
      baseUrl: "https://1.1.1.1/v1",
      model: "chat",
      embeddingModel: "vector-a",
      purpose: "EMBEDDING",
    },
  };
  await assert.rejects(ai.createProvider(actor, mutation.input), {
    code: "CONFLICT",
  });
  const preview = await change.previewEmbeddingChange(actor, mutation);
  assert.equal(await loadAiConfig(), null);
  assert.equal(
    (
      await sql`select count(*)::int n from job where kind='ai.embedding-rebuild'`
    )[0]!.n,
    0,
  );
  await assert.rejects(
    change.confirmEmbeddingChange(actor, preview.id, {
      token: "wrong",
      acknowledged: true,
      modelName: "vector-a",
    }),
    { code: "CONFLICT" },
  );
  await assert.rejects(
    change.confirmEmbeddingChange(
      { ...actor, memberId: randomUUID() },
      preview.id,
      { token: preview.token, acknowledged: true, modelName: "vector-a" },
    ),
    { code: "FORBIDDEN" },
  );
  const confirmed = await change.confirmEmbeddingChange(actor, preview.id, {
    token: preview.token,
    acknowledged: true,
    modelName: "vector-a",
  });
  const duplicate = await change.confirmEmbeddingChange(actor, preview.id, {
    token: preview.token,
    acknowledged: true,
    modelName: "vector-a",
  });
  assert.equal(confirmed.jobId, duplicate.jobId);
  assert.equal(await loadAiConfig(), null);
  // 无文档也需要验证真实候选模型；用受控注入验证成功切换。
  await run(confirmed.id, confirmed.jobId!, {
    probe: async (cfg) => {
      assert.equal(cfg.model, "vector-a");
      return { ok: true };
    },
  });
  assert.equal((await loadAiConfig())!.model, "vector-a");
  const providers = await ai.listProviders(actor),
    provider = providers[0]!;
  const next = {
    action: "update" as const,
    id: provider.id,
    patch: { embeddingModel: "vector-b" },
  };
  await assert.rejects(ai.updateProvider(actor, provider.id, next.patch), {
    code: "CONFLICT",
  });
  const p2 = await change.previewEmbeddingChange(actor, next);
  const c2 = await change.confirmEmbeddingChange(actor, p2.id, {
    token: p2.token,
    acknowledged: true,
    modelName: "vector-b",
  });
  await assert.rejects(
    run(c2.id, c2.jobId!, {
      probe: async () => ({ ok: false, reason: "维度错误" }),
    }),
    /重建失败/,
  );
  assert.equal((await loadAiConfig())!.model, "vector-a");
  assert.equal((await change.listEmbeddingChanges(actor))[0]!.status, "FAILED");
  const expired = await change.previewEmbeddingChange(actor, next);
  await sql`update ai_embedding_change set expires_at=now()-interval '1 second' where id=${expired.id}`;
  await assert.rejects(
    change.confirmEmbeddingChange(actor, expired.id, {
      token: expired.token,
      acknowledged: true,
      modelName: "vector-b",
    }),
    { code: "CONFLICT" },
  );
  const project = await createProject(actor, {
    key: "SWITCH",
    name: "向量切换验证",
  });
  projectId = project.id;
  const first = await createPage(actor, projectId, {
    title: "部署一",
    content: "# 部署一\n第一份部署手册",
  });
  const second = await createPage(actor, projectId, {
    title: "部署二",
    content: "# 部署二\n第二份部署手册",
  });
  await reindexPage(actor, first!.id, "FULL");
  await reindexPage(actor, second!.id, "FULL");
  assert.equal(
    (await searchKnowledge(actor, projectId, "部署")).mode,
    "vector",
  );
  const p3 = await change.previewEmbeddingChange(actor, next);
  const c3 = await change.confirmEmbeddingChange(actor, p3.id, {
    token: p3.token,
    acknowledged: true,
    modelName: "vector-b",
  });
  failedPage = true;
  await assert.rejects(run(c3.id, c3.jobId!), /重建失败/);
  assert.equal((await loadAiConfig())!.model, "vector-a");
  assert.equal(countB, 2);
  // 失败后普通索引继续前进；重试不能把全局代倒退，也不能污染切换前已开始的查询。
  await reindexPage(actor, first!.id, "FULL");
  const generationBeforeRetry = (await loadAiConfig())!.generation;
  const fetchBeforeSwitch = globalThis.fetch;
  let releaseOldQuery!: () => void, signalOldQuery!: () => void;
  const oldQueryStarted = new Promise<void>((resolve) => {
    signalOldQuery = resolve;
  });
  const oldQueryRelease = new Promise<void>((resolve) => {
    releaseOldQuery = resolve;
  });
  globalThis.fetch = async (url, init) => {
    const body = JSON.parse(String(init?.body));
    if (body.input[0] === "切换中的查询") {
      signalOldQuery();
      await oldQueryRelease;
    }
    return fetchBeforeSwitch(url, init);
  };
  const oldQuery = searchKnowledge(actor, projectId, "切换中的查询");
  await oldQueryStarted;
  const retry = await change.previewEmbeddingRetry(actor, c3.id);
  const c4 = await change.confirmEmbeddingChange(actor, retry.id, {
    token: retry.token,
    acknowledged: true,
    modelName: "vector-b",
  });
  failedPage = false;
  await run(c4.id, c4.jobId!);
  const generationAfterRetry = (await loadAiConfig())!.generation;
  releaseOldQuery();
  const oldAnswer = await oldQuery;
  globalThis.fetch = fetchBeforeSwitch;
  assert.ok(
    generationAfterRetry > generationBeforeRetry,
    "重试必须使用新代，不能倒退",
  );
  assert.equal(oldAnswer.mode, "vector");
  assert.equal(oldAnswer.hits.length, 2, "切换前开始的旧查询仍能读取完整旧代");
  assert.equal(countB, 3, "重试仅重建失败页，已完成页不再次调用模型");
  assert.equal((await loadAiConfig())!.model, "vector-b");
  const switched = await searchKnowledge(actor, projectId, "部署");
  assert.equal(switched.mode, "vector");
  assert.equal(switched.hits.length, 2);
  const beforeReplay = countB;
  await runEmbeddingChange(c4.id, c4.jobId!, {
    lockedBy: "embedding-test",
    attempts: 1,
  });
  assert.equal(countB, beforeReplay);
  initialMigration = false;
  const confirm = async (
    p: Awaited<ReturnType<typeof change.previewEmbeddingChange>>,
  ) =>
    change.confirmEmbeddingChange(actor, p.id, {
      token: p.token,
      acknowledged: true,
      modelName: p.targetModel,
    });
  const rebuild = () =>
    change.previewEmbeddingChange(actor, {
      action: "rebuild",
      id: provider.id,
    });
  // 旧租约不能启动模型，也不能把新租约持有者的任务改成失败。
  const leaseChange = await confirm(await rebuild());
  const leaseBefore = outbound;
  await sql`update job set status='RUNNING',locked_by='new-owner',attempts=2 where id=${leaseChange.jobId}`;
  await assert.rejects(
    runEmbeddingChange(leaseChange.id, leaseChange.jobId!, {
      lockedBy: "old-owner",
      attempts: 1,
    }),
    /JOB_INTERRUPTED/,
  );
  assert.equal(outbound, leaseBefore);
  assert.equal(
    (
      await sql`select status from ai_embedding_change where id=${leaseChange.id}`
    )[0]!.status,
    "PENDING",
  );
  await change.cancelEmbeddingChange(actor, leaseChange.id);
  // 取消发生在模型请求途中：保留该次已知用量，但不能激活候选代。
  const cancelChange = await confirm(await rebuild()),
    oldSpace = (await loadAiConfig())!.space;
  onVector = async () => {
    onVector = null;
    await change.cancelEmbeddingChange(actor, cancelChange.id);
  };
  await assert.rejects(
    run(cancelChange.id, cancelChange.jobId!),
    /CHANGE_CANCELLED/,
  );
  assert.equal((await loadAiConfig())!.space, oldSpace);
  assert.equal(
    (
      await sql`select status from ai_embedding_change where id=${cancelChange.id}`
    )[0]!.status,
    "CANCELLED",
  );
  // 发布正文会先提交、随后等索引锁；模拟提交后必须补建变动页。
  const edited = await confirm(await rebuild());
  let documentsBuilt = 0;
  onVector = async (body) => {
    if (!body.input[0]?.includes("部署手册")) return;
    documentsBuilt++;
    if (documentsBuilt === 2) {
      const p = (
        await sql`select page_id from index_job where generation=(select generation from ai_embedding_change where id=${edited.id}) and status='SUCCEEDED' order by finished_at limit 1`
      )[0]!;
      const [rev] = await db
        .insert(pageRevision)
        .values({
          pageId: p.page_id,
          revisionNo: 2,
          content: "# 新版\n第三份部署手册已更新",
          authorId: actor.memberId,
        })
        .returning();
      await db
        .update(page)
        .set({ currentRevisionId: rev!.id })
        .where(eq(page.id, p.page_id));
    }
  };
  await run(edited.id, edited.jobId!);
  onVector = null;
  assert.equal(documentsBuilt, 3, "最终复核发现变化后必须补建");
  assert.notEqual((await loadAiConfig())!.space, oldSpace);
  const latest = await searchKnowledge(actor, projectId, "部署");
  assert.equal(latest.mode, "vector");
  assert.ok(latest.hits.some((h) => h.snippet.includes("已更新")));
  // 重建期间文档归档或删除，候选不能继续保留其切片。
  const removed = await confirm(await rebuild());
  let handledRemoval = false;
  onVector = async (body) => {
    if (handledRemoval || !body.input[0]?.includes("部署手册")) return;
    handledRemoval = true;
    await db
      .update(page)
      .set({ archivedAt: new Date() })
      .where(eq(page.id, first!.id));
    await db
      .update(page)
      .set({ deletedAt: new Date() })
      .where(eq(page.id, second!.id));
  };
  await run(removed.id, removed.jobId!);
  onVector = null;
  assert.equal(
    (await searchKnowledge(actor, projectId, "部署")).hits.length,
    0,
  );
  const [removedChunks] =
    await sql`select count(*)::int n from page_chunk where generation=(select generation from ai_embedding_change where id=${removed.id})`;
  assert.equal(removedChunks!.n, 0);
  await db.update(page).set({ archivedAt: null }).where(eq(page.id, first!.id));
  await db.update(page).set({ deletedAt: null }).where(eq(page.id, second!.id));
  await reindexPage(actor, first!.id, "FULL");
  await reindexPage(actor, second!.id, "FULL");
  const stopped = await confirm(await rebuild());
  await sql`update job set status='DEAD' where id=${stopped.jobId}`;
  const beforeRecover = outbound;
  await change.recoverEmbeddingChanges();
  assert.equal(outbound, beforeRecover);
  const recovered = (await change.listEmbeddingChanges(actor)).find(
    (c) => c.id === stopped.id,
  )!;
  assert.equal(recovered.status, "FAILED");
  assert.equal(recovered.errorCode, "PROCESS_INTERRUPTED");
  console.log("PASS 并发归档/删除不激活失效切片，任务恢复不自动重发模型");
  // 确认后配置又变更，不允许继续重建。
  const staleChange = await confirm(await rebuild());
  const { putSettings } =
    await import("../src/server/services/setting.service.ts");
  await putSettings({ "ai.dimensions": 1024, "ai.enabled": false });
  const beforeStale = outbound;
  await assert.rejects(
    run(staleChange.id, staleChange.jobId!),
    /CONFIGURATION_CHANGED/,
  );
  assert.equal(outbound, beforeStale);
  await putSettings({ "ai.enabled": true });
  console.log(
    "PASS 租约、途中取消、并发正文补建、同名模型新版本与源配置变化保护",
  );
  const chat = await ai.createProvider(actor, {
    provider: "OPENAI_COMPAT",
    baseUrl: "https://1.1.1.1/v1",
    model: "chat-a",
    embeddingModel: "unused",
    purpose: "LLM",
    apiKey: "test-only",
  });
  const { readEffectiveModel } =
    await import("../src/server/services/ai-effective-config.service.ts");
  const chatBefore = await readEffectiveModel("chat");
  await ai.updateProvider(actor, chat.id, { note: "备注不改变推理配置" });
  assert.equal(
    (await readEffectiveModel("chat"))!.revision,
    chatBefore!.revision,
  );
  await ai.updateProvider(actor, chat.id, { model: "chat-b" });
  const chatAfter = await readEffectiveModel("chat");
  assert.notEqual(chatAfter!.revision, chatBefore!.revision);
  assert.equal(chatAfter!.providerId, chat.id);
  assert.equal((await loadAiConfig())!.model, "vector-b");
  globalThis.fetch = async () =>
    Response.json({
      model: "chat-b-returned",
      choices: [{ message: { content: "OK" } }],
      usage: { prompt_tokens: 5, completion_tokens: 2, total_tokens: 7 },
    });
  const test = await ai.testProvider(actor, chat.id);
  assert.equal(test.ok, true);
  assert.equal(
    (await readEffectiveModel("chat"))!.revision,
    chatAfter!.revision,
    "连接测试不改变配置版本",
  );
  const [testCall] =
    await sql`select * from ai_call_record where source='MODEL_TEST' and kind='CHAT' order by started_at desc limit 1`;
  assert.equal(testCall!.snapshot.model, "chat-b");
  assert.equal(Number(testCall!.total_tokens), 7);
  assert.equal(testCall!.returned_model, "chat-b-returned");
  await ai.deleteProvider(actor, chat.id);
  const [historical] =
    await sql`select snapshot from ai_call_record where id=${testCall!.id}`;
  assert.equal(historical!.snapshot.model, "chat-b");
  assert.equal(historical!.snapshot.providerId, chat.id);

  console.log(
    "PASS 实际文档：旧索引持续服务、第二页失败不切换、重试复用完成页、全量原子切换与重入",
  );
  console.log(
    "PASS 向量变更预览不生效、双确认、权限、过期、重复提交和失败保留旧配置",
  );
} finally {
  globalThis.fetch = originalFetch;
  await sql.end();
}

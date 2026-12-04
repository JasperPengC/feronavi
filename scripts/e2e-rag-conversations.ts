/** 一次性真实PostgreSQL：并发/取消/失权/分页/重放；模型传输为可控合成响应。 */
import "./_env.ts";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import postgres from "postgres";
import { and, eq, inArray } from "drizzle-orm";
import { db, sql } from "../src/db/index.ts";
import { member, role, roleAssignment, team, page, ragConversation, ragMessage, setting } from "../src/db/schema.ts";
import { loadActor } from "../src/server/auth/actor-loader.ts";
import { createProject } from "../src/server/services/project.service.ts";
import { createPage, getPage, setPermissions } from "../src/server/services/wiki.service.ts";
import { reindexPage } from "../src/server/services/knowledge.service.ts";
import { putSettings } from "../src/server/services/setting.service.ts";
import * as service from "../src/server/services/rag-conversation.service.ts";
import { closeCache } from "../src/server/auth/cache.ts";
import { ensureInitialized } from "./_test-helpers.ts";
import type { RagMessageResult } from "../src/shared/rag-conversations.ts";

assert.match(new URL(process.env.DATABASE_URL!).pathname, /^\/feronavi_test_[a-f0-9]{32}$/u);
const independent = postgres(process.env.DATABASE_URL!, { max: 1, onnotice: () => {} });
const realFetch = globalThis.fetch;
let passed = 0, calls = 0, lastPrompt = "";
let transientFailures = 0;
const check = (name: string, value: unknown) => { assert.ok(value, name); passed++; console.log(`PASS ${name}`); };
const request = (question = "星桥迁移回滚") => ({ requestId: randomUUID(), question });
let releaseModel: (() => void) | undefined;
let modelStarted: (() => void) | undefined;
let modelHold: Promise<void> | undefined;
function holdModel() {
  modelHold = new Promise<void>(resolve => { releaseModel = resolve; });
  return new Promise<void>(resolve => { modelStarted = resolve; });
}
async function waitForModel(started: Promise<void>, sending: Promise<RagMessageResult>) {
  await Promise.race([started, sending.then(result => {
    throw new Error(`模型传输开始前请求已结束：${result.message.status}；${result.message.reply?.note ?? "未返回回答"}`);
  })]);
}
function assertFailedUsageReply(reply: RagMessageResult["message"]["reply"] | undefined) {
  assert.ok(reply?.usage?.attempts.length, "失败后仍保留供应商调用计量");
  const { usage: _usage, ...failure } = reply!;
  assert.deepEqual(failure, {
    ok: false, answer: null, citations: [], mode: "none",
    scope: { projectIds: [], projectCount: 0 }, note: "本轮回答未完成",
  });
}
try {
  await ensureInitialized();
  // 只在这个随机库重复执行本迁移，验证幂等；不涉及任何应用库。
  const migration = await readFile(new URL("../drizzle/0073_rag_conversations.sql", import.meta.url), "utf8");
  for (let i = 0; i < 2; i++) await independent.unsafe(migration.replaceAll("--> statement-breakpoint", ""));
  check("0073迁移可在隔离库重复执行", true);
  const [adminRole] = await db.select().from(role).where(eq(role.key, "ADMIN"));
  const [memberRole] = await db.select().from(role).where(eq(role.key, "MEMBER"));
  const makeMember = async (name: string) => (await db.insert(member).values({ username: `rag-conv-${name}-${randomUUID().slice(0, 8)}`, name, passwordHash: "no-login", status: "ACTIVE" }).returning())[0]!;
  const adminMember = await makeMember("admin"), owner = await makeMember("owner"), outsider = await makeMember("outsider");
  await db.insert(roleAssignment).values({ memberId: adminMember.id, roleId: adminRole!.id, scopeType: "ORG" });
  const admin = (await loadActor(adminMember.id))!;
  const a = await createProject(admin, { key: `RCA${randomUUID().slice(0, 6).toUpperCase()}`, name: "合成会话项目甲" });
  const b = await createProject(admin, { key: `RCB${randomUUID().slice(0, 6).toUpperCase()}`, name: "合成会话项目乙" });
  await db.insert(roleAssignment).values([a, b].map(p => ({ memberId: owner.id, roleId: memberRole!.id, scopeType: "PROJECT", scopeId: p.id })));
  const actor = (await loadActor(owner.id))!, other = (await loadActor(outsider.id))!;
  await db.delete(setting).where(inArray(setting.key, ["ai.enabled", "ai.baseUrl", "ai.model", "ai.apiKey", "ai.chatModel", "ai.chatBaseUrl", "ai.chatApiKey"]));
  const pageA = (await createPage(admin, a.id, { title: "甲星桥迁移", content: "# 星桥迁移\n星桥迁移校验失败时回滚至双轨检查点。" }))!;
  const pageB = (await createPage(admin, b.id, { title: "乙星桥迁移", content: "# 星桥迁移\n星桥迁移乙项目必须暂停发布，使用独立回滚方案。" }))!;
  await reindexPage(admin, pageA.id, "FULL", { skipEmbedding: true }); await reindexPage(admin, pageB.id, "FULL", { skipEmbedding: true });
  await putSettings({ "ai.chatBaseUrl": "https://1.1.1.1/v1", "ai.chatModel": "synthetic-rag-conversation" });
  globalThis.fetch = (async (_input, init) => {
    const body=JSON.parse(String(init?.body??'{}')) as {stream:boolean;tools?:unknown[];messages:{role:string;content:string}[]};
    assert.equal(body.stream,true);
    const firstTurn=!!body.tools?.length&&!body.messages.some(m=>m.role==='tool');
    if(firstTurn)calls++;
    lastPrompt=String(init?.body??'');
    // Pause after real retrieval for ACL tests, or before transient failure for retry/cancel tests.
    if((!body.tools?.length||(firstTurn&&transientFailures>0))&&modelHold){modelStarted?.();modelStarted=undefined;const hold=modelHold;modelHold=undefined;await hold;}
    if(firstTurn&&transientFailures>0){transientFailures--;throw new DOMException('合成供应商超时','TimeoutError');}
    const projectId=/"id":"([^"]+)"/u.exec(body.messages[0]!.content)?.[1];
    const question=body.messages.filter(m=>m.role==='user').at(-1)?.content??'星桥迁移';
    const delta=firstTurn?{tool_calls:[{index:0,id:'knowledge-read',type:'function',function:{name:'knowledge_search',arguments:JSON.stringify({projectId,q:question,limit:5})}}]}:body.tools?.length?{content:'完成'}:{content:'校验失败时回滚至双轨检查点 [1]。'};
    return new Response(`data: ${JSON.stringify({choices:[{delta}]})}\n\ndata: [DONE]\n\n`,{headers:{'content-type':'text/event-stream'}});
  }) as typeof fetch;
  const ca = await service.createConversation(actor, { projectId: a.id }), cb = await service.createConversation(actor, { projectId: b.id });
  for (const id of [ca.id, randomUUID()]) await assert.rejects(() => service.getConversation(other, id), { code: "NOT_FOUND" });
  check("未知与他人会话所有权同形拒绝", true);
  const started = holdModel(), firstRequest = request("星桥迁移甲专属问题"), sending = service.sendMessage(actor, ca.id, firstRequest);
  await waitForModel(started, sending);
  const duplicate = await service.sendMessage(actor, ca.id, firstRequest);
  check("并发相同requestId返回同pending且只认领一次", duplicate.message.status === "pending" && calls === 1);
  await assert.rejects(() => service.sendMessage(actor, ca.id, request()), { code: "CONFLICT" });
  // 独立数据库连接证明供应商等待期间会话没有锁住事务。
  await independent.begin(async tx => { await tx`set local lock_timeout = '500ms'`; await tx`select id from rag_conversation where id = ${ca.id} for update`; });
  check("模型调用期间没有持有会话锁", true);
  releaseModel!(); const first = await sending;
  check("真实RAG链路保存服务器回答与固定项目来源", first.message.status === "completed" && first.message.reply?.answer?.includes("[1]") && first.message.reply.citations.length > 0 && first.message.reply.citations.every(c => c.projectId === a.id));
  check("独立连接读取持久内容", (await independent`select reply from rag_message where id = ${first.message.id}`)[0]?.reply?.answer === first.message.reply?.answer);
  check("完成后幂等重放不重复调用", (await service.sendMessage(actor, ca.id, firstRequest)).message.id === first.message.id && calls === 1);
  await assert.rejects(() => service.sendMessage(actor, ca.id, { ...firstRequest, question: "不同问题" }), { code: "CONFLICT" });
  await service.sendMessage(actor, cb.id, request("星桥迁移乙独立问题"));
  check("两个会话固定范围与用户上下文隔离", !lastPrompt.includes("甲专属问题") && lastPrompt.includes("乙独立问题") && !lastPrompt.includes("合成会话项目甲"));
  const racingConversation = await service.createConversation(actor, { projectId: a.id });
  const raceRequest = request(), raceStarted = holdModel(), beforeRaceCalls = calls;
  const racers = [service.sendMessage(actor, racingConversation.id, raceRequest), service.sendMessage(actor, racingConversation.id, raceRequest)];
  await waitForModel(raceStarted, Promise.all(racers).then(results => results[0]!));
  const claimedRows = await independent`select id from rag_message where conversation_id = ${racingConversation.id}`;
  releaseModel!(); const raced = await Promise.all(racers);
  check("同时认领同requestId只落一行且只调用一次模型", claimedRows.length === 1 && raced[0]!.message.id === raced[1]!.message.id && calls === beforeRaceCalls + 1);
  const cancelStarted = holdModel(), cancellingRequest = request(), cancelling = service.sendMessage(actor, ca.id, cancellingRequest); await waitForModel(cancelStarted, cancelling);
  const cancelled = await service.cancelMessage(actor, ca.id, cancellingRequest.requestId); releaseModel!();
  check("取消先落库且迟到完成不能覆盖", cancelled.message.status === "cancelled" && (await cancelling).message.status === "cancelled");
  const early = request(); await service.cancelMessage(actor, ca.id, early.requestId); const beforeCalls = calls;
  check("先取消再发送的墓碑阻止模型启动", (await service.sendMessage(actor, ca.id, early)).message.status === "cancelled" && calls === beforeCalls);
  const deleteStarted = holdModel(), deleting = service.sendMessage(actor, ca.id, request()); await waitForModel(deleteStarted, deleting);
  await service.updateConversation(actor, ca.id, { title: "手工会话名", deleted: true });
  check("软删除可从已删除列表恢复", (await service.listConversations(actor, { deleted: "true", page: 1, pageSize: 50 })).items.some(c => c.id === ca.id));
  await service.updateConversation(actor, ca.id, { deleted: false }); releaseModel!();
  check("恢复会话不复活删除前模型且保留手工名称", (await deleting).message.status === "cancelled" && (await service.getConversation(actor, ca.id)).conversation.title === "手工会话名");
  const retryConversation = await service.createConversation(actor, { projectId: a.id });
  transientFailures = 1;
  const retryRequest = request(), retryCalls = calls;
  const recovered = await service.sendMessage(actor, retryConversation.id, retryRequest);
  const retryRows = await independent`select id from rag_message where conversation_id = ${retryConversation.id}`;
  check("供应商首轮超时自动恢复且只保存一条问题", recovered.message.status === "completed" && calls === retryCalls + 2 && retryRows.length === 1);
  transientFailures = 3;
  const planningRetryCalls = calls;
  const planningRecovered = await service.sendMessage(actor, retryConversation.id, request());
  check("供应商三次超时后仅恢复一次规划并完成回答", planningRecovered.message.status === "completed" && calls === planningRetryCalls + 4);
  transientFailures = 6;
  const exhaustedCalls = calls, exhaustedRequest = request();
  const exhausted = await service.sendMessage(actor, retryConversation.id, exhaustedRequest);
  check("供应商重试和一次规划恢复均超时后停止，幂等重放不再调用", exhausted.message.status === "failed" && calls === exhaustedCalls + 6 && (await service.sendMessage(actor, retryConversation.id, exhaustedRequest)).message.id === exhausted.message.id && calls === exhaustedCalls + 6);
  for (const action of ["cancel", "delete"] as const) {
    const c = await service.createConversation(actor, { projectId: a.id });
    transientFailures = 1;
    const start = holdModel(), input = request(), before = calls;
    const pending = service.sendMessage(actor, c.id, input); await waitForModel(start, pending);
    if (action === "cancel") await service.cancelMessage(actor, c.id, input.requestId);
    else await service.updateConversation(actor, c.id, { deleted: true });
    releaseModel!();
    check(`${action}后原请求超时也不再启动下一次调用`, (await pending).message.status === "cancelled" && calls === before + 1);
  }
  const stale = await db.insert(ragMessage).values({ conversationId: ca.id, ...request(), status: "pending", updatedAt: new Date(0) }).returning();
  await service.getConversation(actor, ca.id);
  check("详情轮询将超3分钟pending回收failed", (await db.select().from(ragMessage).where(eq(ragMessage.id, stale[0]!.id)))[0]?.status === "failed");
  // 权限主体也必须刷新：ACL行不变，仅撤销TEAM角色指派。
  const [aclTeam] = await db.insert(team).values({ name: `合成ACL团队-${randomUUID().slice(0, 8)}` }).returning();
  await db.insert(roleAssignment).values({ memberId: owner.id, roleId: memberRole!.id, scopeType: "TEAM", scopeId: aclTeam!.id });
  const teamActor = (await loadActor(owner.id))!;
  const restrictedPage = (await createPage(admin, a.id, { title: "松桥机密协议", content: "# 松桥机密\n松桥机密必须保留隔离检查点。", visibility: "RESTRICTED" }))!;
  await reindexPage(admin, restrictedPage.id, "FULL", { skipEmbedding: true });
  await setPermissions(admin, restrictedPage.id, [{ principalType: "TEAM", principalId: aclTeam!.id, canRead: true, canWrite: false }]);
  const restrictedConversation = await service.createConversation(teamActor, { projectId: a.id });
  const roleStarted = holdModel(), roleSending = service.sendMessage(teamActor, restrictedConversation.id, request("松桥机密")); await waitForModel(roleStarted, roleSending);
  await db.delete(roleAssignment).where(and(eq(roleAssignment.memberId, owner.id), eq(roleAssignment.scopeType, "TEAM"), eq(roleAssignment.scopeId, aclTeam!.id)));
  const freshOwner = (await loadActor(owner.id))!;
  await assert.rejects(() => getPage(freshOwner, restrictedPage.id), { code: "FORBIDDEN" }); releaseModel!();
  const roleResult = await roleSending;
  assertFailedUsageReply(roleResult.message.reply);
  check("模型等待期间撤销TEAM主体指派，迟到响应仅保留失败计量", roleResult.message.status === "failed");
  const staleRead = await service.getConversation(teamActor, restrictedConversation.id);
  assertFailedUsageReply(staleRead.messages[0]?.reply);
  check("持有旧Actor也不能恢复已撤销主体的答案或来源", staleRead.messages[0]?.status === "failed");
  const orgOnly = await makeMember("org-only");
  await db.insert(roleAssignment).values({ memberId: orgOnly.id, roleId: adminRole!.id, scopeType: "ORG" });
  const orgActor = (await loadActor(orgOnly.id))!, orgConversation = await service.createConversation(orgActor, { projectId: a.id });
  const orgStarted = holdModel(), orgSending = service.sendMessage(orgActor, orgConversation.id, request()); await waitForModel(orgStarted, orgSending);
  await db.delete(roleAssignment).where(eq(roleAssignment.memberId, orgOnly.id)); releaseModel!();
  const orgResult = await orgSending;
  check("模型等待期间撤销ORG指派，最终范围失效且不返回答案", !orgResult.conversation.available && orgResult.message.status === "unavailable" && orgResult.message.reply === null);
  await db.insert(roleAssignment).values({ memberId: orgOnly.id, roleId: adminRole!.id, scopeType: "ORG" });
  const disabledStarted = holdModel(), disabledSending = service.sendMessage(orgActor, orgConversation.id, request()); await waitForModel(disabledStarted, disabledSending);
  await db.update(member).set({ status: "DISABLED" }).where(eq(member.id, orgOnly.id)); releaseModel!();
  await assert.rejects(() => disabledSending, { code: "FORBIDDEN" });
  check("模型等待期间禁用账号，最终拒绝返回消息", true);
  const noEvidence = await service.createConversation(actor, { projectId: a.id });
  check("正常无结果仍为completed", (await service.sendMessage(actor, noEvidence.id, request("xyzzyunfindable"))).message.status === "completed");
  await db.update(page).set({ visibility: "RESTRICTED" }).where(eq(page.id, pageA.id));
  await setPermissions(admin, pageA.id, [{ principalType: "MEMBER", principalId: admin.memberId, canRead: true, canWrite: true }]);
  const hidden = await service.getConversation(actor, ca.id);
  check("撤销Wiki权限整轮隐藏答案和引用", hidden.messages.find(m => m.id === first.message.id)?.status === "unavailable" && hidden.messages.find(m => m.id === first.message.id)?.reply === null);
  check("重放与取消出口同样隐藏旧答案", (await service.sendMessage(actor, ca.id, firstRequest)).message.reply === null && (await service.cancelMessage(actor, ca.id, firstRequest.requestId)).message.reply === null);
  const exported = await service.exportConversationData(actor);
  check("本人导出经过权限过滤且其他账号为空", exported.messages.find(m => m.id === first.message.id)?.reply === null && (await service.exportConversationData(other)).conversations.length === 0);
  const all = await service.createConversation(actor, {});
  await assert.rejects(() => service.getConversation(actor, all.id, undefined, [a.id]), { code: "NOT_FOUND" });
  await assert.rejects(() => service.createConversation(actor, {}, [a.id]), { code: "NOT_FOUND" });
  const whitelisted = await service.listConversations(actor, { deleted: "false", page: 1, pageSize: 50 }, [a.id]);
  check("令牌列表分页与总量只统计白名单固定项目", whitelisted.items.every(c => c.projectId === a.id) && whitelisted.total === whitelisted.items.length);
  await db.delete(roleAssignment).where(and(eq(roleAssignment.memberId, actor.memberId), eq(roleAssignment.scopeId, b.id)));
  const revoked = (await loadActor(actor.memberId))!;
  check("项目范围撤销后会话标为不可用", !(await service.getConversation(revoked, cb.id)).conversation.available);
  await assert.rejects(() => service.sendMessage(revoked, cb.id, request()), { code: "NOT_FOUND" });
  const pagination = await service.createConversation(actor, { projectId: a.id });
  const base = Date.now() - 10000;
  await db.insert(ragMessage).values(Array.from({ length: 105 }, (_, i) => ({ conversationId: pagination.id, ...request(`分页${i}`), status: "completed", createdAt: new Date(base + i), updatedAt: new Date(base + i) })));
  const recent = await service.getConversation(actor, pagination.id), older = await service.getConversation(actor, pagination.id, recent.messages[0]!.id);
  check("消息最新100正序和向前游标无遗漏", recent.messages.length === 100 && recent.messages[0]?.question === "分页5" && recent.hasMore && older.messages.length === 5 && !older.hasMore);
  const [persisted] = await db.select().from(ragConversation).where(eq(ragConversation.id, ca.id));
  check("数据由actor.memberId拥有", persisted?.ownerId === actor.memberId);
  console.log(`RAG会话隔离验收：${passed}项通过（合成模型传输，真实RAG检索/权限/数据库）`);
} finally {
  releaseModel?.(); globalThis.fetch = realFetch; await independent.end(); await closeCache(); await sql.end();
}

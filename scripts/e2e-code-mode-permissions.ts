import "./_env.ts";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { and, eq } from "drizzle-orm";
import { db, sql } from "../src/db/index.ts";
import { member, role, roleAssignment, projectMembership, pagePermission, page, apiToken, workItem, mcpToolPolicy } from "../src/db/schema.ts";
import { loadActor } from "../src/server/auth/actor-loader.ts";
import { createProject } from "../src/server/services/project.service.ts";
import { createPage } from "../src/server/services/wiki.service.ts";
import { createToken, authenticateToken } from "../src/server/services/token.service.ts";
import { tokenCodeAccess, assistantCodeAccess } from "../src/server/services/code-mode-access.ts";
import { ALL_TOOLS } from "../src/server/application/capabilities/tools.ts";
import { codeMode } from "../src/server/application/code-mode/service.ts";
import { invokeCapability } from "../src/server/application/tool-gateway.ts";
import { tokenCapabilityAccess } from "../src/server/application/token-capability-access.ts";
import { createWorkItem } from "../src/server/services/work-item.service.ts";
import { executeAssistantTool } from "../src/server/services/assistant-tools.ts";
import { createComment } from "../src/server/services/comment.service.ts";
import { upload } from "../src/server/services/attachment.service.ts";

const [person] = await db.insert(member).values({ username: `code-acl-${randomUUID()}`, email: `${randomUUID()}@test.invalid`, name: "执行资料权限验收", passwordHash: "unused", status: "ACTIVE" }).returning();
const [admin] = await db.select().from(role).where(eq(role.key, "ADMIN"));
await db.insert(roleAssignment).values({ memberId: person!.id, roleId: admin!.id, scopeType: "ORG", scopeId: null });
const actor = (await loadActor(person!.id))!;
try {
  const project = await createProject(actor, { key: `G${randomUUID().replaceAll("-", "").slice(0,10).toUpperCase()}`, name: "执行资料 ACL" });
  const restricted = await createPage(actor, project.id, { title: "计划不可泄漏", content: "受限原文", visibility: "RESTRICTED" });
  const token = await createToken(actor, { name: "ACL 验收", tier: "READ_WRITE", projectWhitelist: [project.id] });
  const initial = (await authenticateToken(token.token, "127.0.0.1"))!;
  const access = await tokenCodeAccess({ actor: initial.actor, token: initial.ctx }, ALL_TOOLS);
  const direct = tokenCapabilityAccess({ actor: initial.actor, token: initial.ctx });
  const [firstItem, secondItem] = await Promise.all(["父项", "关联项"].map(title => createWorkItem(actor, project.id, { title, type: "TASK" })));
  const linked = await invokeCapability(direct, ALL_TOOLS.find(tool => tool.name === "workitem.link")!, { fromWorkItemId: firstItem!.id, toWorkItemId: secondItem!.id, type: "RELATES_TO", userConfirmed: true });
  const unlinked = await invokeCapability(direct, ALL_TOOLS.find(tool => tool.name === "workitem.unlink")!, { workItemId: firstItem!.id, relationId: linked.id, userConfirmed: true });
  assert.equal((unlinked.result as { ok: boolean }).ok, true, "受限令牌删除子关联后仍应按受信父范围完成权限复核");
  const [receiptPerson] = await db.insert(member).values({ username: `receipt-${randomUUID()}`, email: `${randomUUID()}@test.invalid`, name: "回执能力验收", passwordHash: "unused", status: "ACTIVE" }).returning();
  await db.insert(roleAssignment).values({ memberId: receiptPerson!.id, roleId: admin!.id, scopeType: "ORG", scopeId: null });
  const receiptActor = (await loadActor(receiptPerson!.id))!;
  const receiptToken = await createToken(receiptActor, { name: "内部核验与直接能力分离", tier: "READ_WRITE", projectWhitelist: [project.id] });
  const receiptIdentity = (await authenticateToken(receiptToken.token, "127.0.0.1"))!;
  await db.insert(mcpToolPolicy).values({ tokenId: receiptToken.row.id, toolName: "comment.list", effect: "DENY" });
  const receiptComment = await createComment(actor, { targetType: "WORK_ITEM", targetId: firstItem!.id, body: "内部核验评论" });
  for (const surface of ["token", "assistant"] as const) {
    const receiptAccess = surface === "token" ? await tokenCodeAccess({ actor: receiptIdentity.actor, token: receiptIdentity.ctx }, ALL_TOOLS)
      : await assistantCodeAccess({ actor: receiptIdentity.actor, token: receiptIdentity.ctx, projectIds: [project.id], check: async () => {} }, { namespace: randomUUID(), tools: ALL_TOOLS });
    const input = { requestId: randomUUID(), code: 'return await api.call("workitem.comments",{workItemId:input.workItemId});', input: { workItemId: firstItem!.id } };
    const reply = await codeMode.execute(receiptAccess, input);
    assert.equal(reply.execution.status, "completed");
    assert.ok(JSON.stringify(reply.result).includes(receiptComment!.id));
    assert.ok(reply.facts.some(fact => fact.toolName === "comment.list" && fact.phase === "verify"), "必须包含真实内部评论核验事实");
    assert.deepEqual(await codeMode.readRequest(receiptAccess, input.requestId), reply, "回执查询应保留完整事实且不要求开放内部能力");
    assert.deepEqual(await codeMode.execute(receiptAccess, input), reply, "同请求重放仅恢复原回执");
    await assert.rejects(receiptAccess.read("comment.list", { projectId: project.id, targetType: "WORK_ITEM", targetId: firstItem!.id }), { code: "FORBIDDEN" });
    await db.insert(mcpToolPolicy).values({ tokenId: receiptToken.row.id, toolName: "workitem.comments", effect: "DENY" });
    try { await assert.rejects(codeMode.readRequest(receiptAccess, input.requestId), { code: "FORBIDDEN" }); }
    finally {
      await db.delete(mcpToolPolicy).where(and(eq(mcpToolPolicy.tokenId, receiptToken.row.id), eq(mcpToolPolicy.toolName, "workitem.comments")));
    }
  }
  console.log("PASS 两种Code入口区分直接调用与内部核验；完整回执和重放可读，直接能力拒绝与撤权门禁仍有效");
  const outside = await createProject(actor, { key: `N${randomUUID().replaceAll("-", "").slice(0,10).toUpperCase()}`, name: "即时写后撤权范围" });
  const create = ALL_TOOLS.find(tool => tool.name === "workitem.create")!;
  for (const restriction of ["read-only", "no-permissions", "foreign-project"] as const) {
    const narrowed = {
      actor: restriction === "no-permissions" ? { ...initial.actor, permissions: new Set<string>(), rolePermissions: new Map<string, ReadonlySet<string>>() } : initial.actor,
      token: { ...initial.ctx, ...(restriction === "read-only" ? { tier: "READ_ONLY" as const } : restriction === "foreign-project" ? { projectWhitelist: [outside.id] } : {}) },
      projectIds: [project.id], check: async () => {},
    };
    const title = `入口权限上限-${restriction}`;
    await assert.rejects(executeAssistantTool(narrowed, create, { projectId: project.id, type: "TASK", title, userConfirmed: true }), error => !!error && typeof error === "object" && "code" in error && ["FORBIDDEN", "NOT_FOUND"].includes(String(error.code)));
    assert.equal((await db.select().from(workItem).where(eq(workItem.title, title))).length, 0, "助手不能用数据库更宽权限覆盖入口限制");
  }
  console.log("PASS 助手入口权限上限：只读档位、空角色权限、项目白名单均不能被实时刷新抬高");
  const get = ALL_TOOLS.find(tool => tool.name === "workitem.get")!;
  const readAssignments = await db.select().from(roleAssignment).where(eq(roleAssignment.memberId, actor.memberId));
  try {
    const concurrentRead = { ...get, handler: async (...args: Parameters<typeof get.handler>) => {
      const value = await get.handler(...args);
      await db.delete(roleAssignment).where(eq(roleAssignment.memberId, actor.memberId));
      return value;
    } };
    await assert.rejects(invokeCapability(tokenCapabilityAccess({ actor: initial.actor, token: initial.ctx }), concurrentRead, { workItemId: firstItem!.id }), { code: "FORBIDDEN" });
  } finally { await db.insert(roleAssignment).values(readAssignments).onConflictDoNothing(); }
  console.log("PASS 读取完成后撤销角色，普通MCP不得交付旧权限取得的数据");
  const [reader] = await db.insert(member).values({ username: `membership-${randomUUID()}`, email: `${randomUUID()}@test.invalid`, name: "仅读项目成员", passwordHash: "unused", status: "ACTIVE" }).returning();
  await db.insert(projectMembership).values({ memberId: reader!.id, projectId: project.id, roleId: admin!.id });
  const readerToken = await createToken(actor, { name: "项目成员撤权", tier: "READ_ONLY", projectWhitelist: [project.id] });
  await db.update(apiToken).set({ memberId: reader!.id }).where(eq(apiToken.id, readerToken.row.id));
  const readerAuth = (await authenticateToken(readerToken.token, "127.0.0.1"))!;
  const membershipRead = { ...get, handler: async (...args: Parameters<typeof get.handler>) => {
    const value = await get.handler(...args);
    await db.delete(projectMembership).where(eq(projectMembership.memberId, reader!.id));
    return value;
  } };
  await assert.rejects(invokeCapability(tokenCapabilityAccess({ actor: readerAuth.actor, token: readerAuth.ctx }), membershipRead, { workItemId: firstItem!.id }), error => !!error && typeof error === "object" && "code" in error && ["FORBIDDEN", "NOT_FOUND"].includes(String(error.code)));
  console.log("PASS 读取期间撤销项目成员关系，即使角色未变化也不得交付旧结果");
  for (const name of ["page.get", "page.list", "page.getRevision", "knowledge.search", "knowledge.ask"])
    for (const surface of ["token", "assistant"]) {
      if (surface === "assistant" && ["page.getRevision", "knowledge.ask"].includes(name)) continue;
      const title = `读取期间撤权-${randomUUID()}`;
      const midReadPage = await createPage(actor, project.id, { title, content: title, visibility: "RESTRICTED" });
      const original = ALL_TOOLS.find(tool => tool.name === name)!;
      const midRead = { ...original, handler: async (...args: Parameters<typeof original.handler>) => {
        const value = await original.handler(...args);
        assert.ok(JSON.stringify(value).includes(midReadPage!.id), "必须先取得真实文档结果，再注入撤权");
        await db.delete(pagePermission).where(eq(pagePermission.pageId, midReadPage!.id));
        return value;
      } };
      const args = name === "page.get" ? { pageId: midReadPage!.id }
        : name === "page.getRevision" ? { projectId: project.id, pageId: midReadPage!.id, revisionId: midReadPage!.currentRevisionId }
        : name === "page.list" ? { projectId: project.id }
        : name === "knowledge.ask" ? { projectId: project.id, question: title } : { projectId: project.id, q: title };
      const execute = surface === "token" ? invokeCapability(tokenCapabilityAccess({ actor: initial.actor, token: initial.ctx }), midRead, args)
        : executeAssistantTool({ actor: initial.actor, token: initial.ctx, projectIds: [project.id], check: async () => {} }, midRead, args);
      await assert.rejects(execute, error => !!error && typeof error === "object" && "code" in error && ["FORBIDDEN", "NOT_FOUND"].includes(String(error.code)));
    }
  console.log("PASS 普通MCP与助手在交付文档详情、历史、列表和知识结果前复核页面ACL");
  const attachmentPage = await createPage(actor, project.id, { title: "评论附件撤权", content: "受限正文", visibility: "RESTRICTED" });
  const parentComment = await createComment(actor, { targetType: "PAGE", targetId: attachmentPage!.id, body: "附件父评论" });
  const data = Buffer.from("不可泄漏的附件");
  const attached = await upload(actor, { targetType: "COMMENT", targetId: parentComment!.id, originalName: "private.txt", mimeType: "text/plain", sizeBytes: data.length, data });
  const download = ALL_TOOLS.find(tool => tool.name === "attachment.download")!;
  const midDownload = { ...download, handler: async (...args: Parameters<typeof download.handler>) => {
    const value = await download.handler(...args);
    assert.equal((value as { dataBase64: string }).dataBase64, data.toString("base64"));
    await db.delete(pagePermission).where(eq(pagePermission.pageId, attachmentPage!.id));
    return value;
  } };
  await assert.rejects(invokeCapability(tokenCapabilityAccess({ actor: initial.actor, token: initial.ctx }), midDownload, { projectId: project.id, targetType: "COMMENT", targetId: parentComment!.id, attachmentId: attached!.id }), error => !!error && typeof error === "object" && "code" in error && ["FORBIDDEN", "NOT_FOUND"].includes(String(error.code)));
  console.log("PASS 评论附件下载交付前复核父文档ACL");
  for (const mutation of ["token-revoked", "scope-narrowed", "actor-role-revoked"] as const) {
    const credential = await createToken(actor, { name: mutation, tier: "READ_WRITE", projectWhitelist: [project.id] });
    const authentication = (await authenticateToken(credential.token, "127.0.0.1"))!;
    const gateway = tokenCapabilityAccess({ actor: authentication.actor, token: authentication.ctx });
    const assignments = await db.select().from(roleAssignment).where(eq(roleAssignment.memberId, actor.memberId));
    const title = `即时写后重验-${mutation}`;
    try {
      const concurrent = { ...create, handler: async (...args: Parameters<typeof create.handler>) => {
        const value = await create.handler(...args);
        if (mutation === "token-revoked") await db.update(apiToken).set({ revokedAt: new Date() }).where(eq(apiToken.id, authentication.ctx.tokenId));
        else if (mutation === "scope-narrowed") await db.update(apiToken).set({ projectWhitelist: [outside.id] }).where(eq(apiToken.id, authentication.ctx.tokenId));
        else await db.delete(roleAssignment).where(eq(roleAssignment.memberId, actor.memberId));
        return value;
      } };
      await assert.rejects(invokeCapability(gateway, concurrent, { projectId: project.id, type: "TASK", title, userConfirmed: true }), { code: "FORBIDDEN" });
      assert.equal((await db.select().from(workItem).where(eq(workItem.title, title))).length, 1, "领域写入已发生，写后撤权不得重放或伪称回滚");
      await assert.rejects(invokeCapability(gateway, create, { projectId: project.id, type: "TASK", title: title + "-禁止后续", userConfirmed: true }), error => !!error && typeof error === "object" && "code" in error && ["FORBIDDEN", "NOT_FOUND"].includes(String(error.code)));
      assert.equal((await db.select().from(workItem).where(eq(workItem.title, title + "-禁止后续"))).length, 0, "撤权后的后续调用不得写入");
    } finally {
      if (mutation === "actor-role-revoked") await db.insert(roleAssignment).values(assignments).onConflictDoNothing();
    }
  }
  console.log("PASS 普通MCP即时写后重验：令牌吊销、项目收窄及角色撤销；受限子关联删除兼容");
  for (const surface of ["token", "assistant"] as const) for (const prepare of [false, true]) {
    const document = await createPage(actor, project.id, { title: "聚合期间受限资料", content: "不得交付旧权限正文", visibility: "RESTRICTED" });
    const deliveryAccess = surface === "token" ? await tokenCodeAccess({ actor: initial.actor, token: initial.ctx }, ALL_TOOLS)
      : await assistantCodeAccess({ actor: initial.actor, token: initial.ctx, projectIds: [project.id], check: async () => {} }, { namespace: randomUUID(), tools: ALL_TOOLS });
    let revoked = false;
    const concurrent: typeof deliveryAccess = { ...deliveryAccess, read: async (name, args) => {
      const value = await deliveryAccess.read(name, args);
      if (name === "page.get" && !revoked) {
        revoked = true;
        await db.delete(pagePermission).where(eq(pagePermission.pageId, document!.id));
      }
      return value;
    } };
    await assert.rejects(codeMode.execute(concurrent, { requestId: randomUUID(),
      code: 'const p=await api.call("page.get",{pageId:input.pageId});' + (prepare ? 'await api.propose("page.create",{projectId:input.projectId,title:"尚未确认"});' : '') + 'return p.title;',
      input: { pageId: document!.id, projectId: project.id } }), error => !!error && typeof error === "object" && "code" in error && ["FORBIDDEN", "NOT_FOUND", "POLICY_CHANGED"].includes(String(error.code)));
    assert.equal(revoked, true, "必须在真实读取成功后再撤销ACL");
  }
  console.log("PASS 两种Code入口在脚本聚合后的交付前复核ACL；撤权后不返回旧结果或保存待确认计划");
  for (const surface of ["token", "assistant"] as const) {
    const document = await createPage(actor, project.id, { title: "失败事实仍须授权", content: "失败前读取的受限正文", visibility: "RESTRICTED" });
    const failedAccess = surface === "token" ? await tokenCodeAccess({ actor: initial.actor, token: initial.ctx }, ALL_TOOLS)
      : await assistantCodeAccess({ actor: initial.actor, token: initial.ctx, projectIds: [project.id], check: async () => {} }, { namespace: randomUUID(), tools: ALL_TOOLS });
    const failedRequestId = randomUUID();
    await assert.rejects(codeMode.execute(failedAccess, { requestId: failedRequestId,
      code: 'await api.call("page.get",{pageId:input.pageId}); return null.field;', input: { pageId: document!.id } }),
    error => !!error && typeof error === "object" && "code" in error && error.code === "SANDBOX_TYPE_ERROR");
    const failed = await codeMode.readRequest(failedAccess, failedRequestId);
    assert.equal(failed.execution.status, "failed");
    assert.ok(failed.facts.some(fact => fact.toolName === "page.get" && typeof fact.bytes === "number"), "仍有权限时保留真实失败前读取事实");
    await db.delete(pagePermission).where(eq(pagePermission.pageId, document!.id));
    await assert.rejects(codeMode.readRequest(failedAccess, failedRequestId),
      error => !!error && typeof error === "object" && "code" in error && ["FORBIDDEN", "NOT_FOUND"].includes(String(error.code)));
  }
  console.log("PASS 两种Code入口的失败记录仍按原读取ACL复核，撤权后不能取得旧事实");
  for (const surface of ["token", "assistant"] as const) {
    const parent = await createPage(actor, project.id, { title: "提交状态受限父文档", content: "受限正文".repeat(90), visibility: "RESTRICTED" });
    const summaryAccess = surface === "token" ? await tokenCodeAccess({ actor: initial.actor, token: initial.ctx }, ALL_TOOLS)
      : await assistantCodeAccess({ actor: initial.actor, token: initial.ctx, projectIds: [project.id], check: async () => {} }, { namespace: randomUUID(), tools: ALL_TOOLS });
    const prepared = await codeMode.execute(summaryAccess, { requestId: randomUUID(),
      code: 'await api.propose("page.create",{projectId:input.projectId,parentId:input.pageId,title:"受限子文档",content:"子正文"});return true;',
      input: { projectId: project.id, pageId: parent!.id } });
    assert.ok(prepared.plan);
    const commitRequestId = randomUUID();
    const committed = await codeMode.commit(summaryAccess, { requestId: commitRequestId, planId: prepared.plan.planId, hash: prepared.plan.hash, version: prepared.plan.version, userConfirmed: true });
    assert.equal(committed.execution.status, "succeeded");
    const full = await codeMode.readPlan(summaryAccess, prepared.plan.planId);
    assert.ok(full.steps.some(step => step.status === "succeeded" && step.verification === "verified" && step.result), "完整回执仍保存经验证的业务结果");
    await db.delete(pagePermission).where(eq(pagePermission.pageId, parent!.id));
    await assert.rejects(codeMode.readPlan(summaryAccess, prepared.plan.planId),
      error => !!error && typeof error === "object" && "code" in error && ["NOT_FOUND", "FORBIDDEN"].includes(String(error.code)));
    const summary = await codeMode.readRequest(summaryAccess, commitRequestId);
    assert.equal(summary.execution.status, "succeeded");
    assert.equal((summary.result as { succeeded: number }).succeeded, 1);
    assert.deepEqual(summary.facts, [], "轻量状态不能携带脱离资源ACL的字节数、分页总量或参数哈希");
  }
  console.log("PASS 两种Code入口的提交状态只保留步骤摘要；完整业务回执仍受当前资料ACL约束");
  const requestId = randomUUID();
  const read = await codeMode.execute(access, { requestId, code: 'const p=await api.call("page.get",{pageId:input.pageId}); return p.title;', input: { pageId: restricted!.id } });
  assert.equal(read.result, "计划不可泄漏");
  const proposed = await codeMode.execute(access, { requestId: randomUUID(), code: 'await api.propose("page.create",{projectId:input.projectId,parentId:input.pageId,title:"机密子文档"}); return true;', input: { projectId: project.id, pageId: restricted!.id } });
  assert.ok(proposed.plan);
  await db.delete(pagePermission).where(eq(pagePermission.pageId, restricted!.id));
  await assert.rejects(codeMode.readRequest(access, requestId), error => !!error && typeof error === "object" && "code" in error && ["NOT_FOUND","FORBIDDEN"].includes(String(error.code)));
  await assert.rejects(codeMode.readPlan(access, proposed.plan!.planId), error => !!error && typeof error === "object" && "code" in error && ["NOT_FOUND","FORBIDDEN"].includes(String(error.code)));
  const refused = await codeMode.commit(access, { requestId: randomUUID(), planId: proposed.plan!.planId, hash: proposed.plan!.hash, version: proposed.plan!.version, userConfirmed: true });
  assert.equal(refused.execution.status, "failed", "准备后撤销父文档权限，提交阶段必须在业务写入前拒绝");
  assert.equal((await db.select().from(page).where(eq(page.title, "机密子文档"))).length, 0, "拒绝后不得创建子文档");
  console.log("PASS 撤销文档 ACL 后历史执行结果与完整写计划均不可读取");
} finally { await sql.end(); }

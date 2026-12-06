import "./_env.ts";
/** 只运行于隔离数据库：验证有限示例、只读权限和真实创建内容。 */
import assert from "node:assert/strict";
import { db, sql } from "../src/db/index.ts";
import { member, projectTemplate } from "../src/db/schema.ts";
import { eq } from "drizzle-orm";
import * as templates from "../src/server/services/project-template.service.ts";
import { hashPassword } from "../src/server/auth/password.ts";
import type { Actor } from "../src/server/permission/actor.ts";

try {
  const [user] = await db.insert(member).values({
    username: "onboarding-admin", name: "示例测试管理员", email: "onboarding@example.test", status: "ACTIVE", passwordHash: await hashPassword("onboarding-test-password-123"),
  }).returning();
  const actor: Actor = { mustChangePassword: false, locale: "zh-CN", timezone: "Asia/Shanghai", theme: null, memberId: user!.id, username: user!.username, name: user!.name,
    permissions: new Set(["project:create", "project:update", "work_item:create", "milestone:manage"]),
    grants: [{ roleKey: "ADMIN", scopeType: "ORG", scopeId: null }] };
  const denied: Actor = { ...actor, permissions: new Set() };
  const custom = await templates.createTemplate(actor, { name: "已有自定义模板", payload: { workItems: [{ title: "自定义工作项", type: "TASK" }] } });
  const storedBefore = await db.select().from(projectTemplate);
  const listed = await templates.listTemplates(actor);
  const examples = listed.filter(row => row.id.startsWith("05000000-0000-4000-8000-"));
  assert.equal(examples.length, 2, "两个有限内置示例必须出现在模板列表");
  assert.deepEqual(await db.select().from(projectTemplate), storedBefore, "读取示例不得写种子或覆盖自定义模板");
  assert.ok(listed.some(row => row.id === custom!.id));
  for (const [index, example] of examples.entries()) {
    const detail = await templates.getTemplate(actor, example.id);
    assert.equal(detail.isBuiltin, true);
    const payload = templates.templatePayloadSchema.parse(detail.payload);
    assert.ok((payload.workItems?.length ?? 0) >= 3 && (payload.workItems?.length ?? 0) <= 4);
    assert.ok(payload.workItems!.every(item => item.title.startsWith("示例：")));
    assert.ok(payload.milestones!.every(item => item.dueDate === undefined));
    assert.equal(payload.iterations, undefined);
    await assert.rejects(templates.getTemplate(denied, example.id), { code: "FORBIDDEN" });
    await assert.rejects(templates.updateTemplate(actor, example.id, { name: "改名" }), { code: "FORBIDDEN" });
    await assert.rejects(templates.deleteTemplate(actor, example.id), { code: "FORBIDDEN" });
    const created = await templates.createProjectFromTemplate(actor, { key: `SAMPLE${index}`, name: detail.name, templateId: example.id });
    assert.deepEqual(created.failures, [], "示例必须能通过真实业务权限与工作流创建");
    assert.equal(created.applied.workItems, payload.workItems!.length);
    const items = await sql`select title, assignee_id, due_date from work_item where project_id=${created.project.id}`;
    assert.equal(items.length, payload.workItems!.length);
    assert.ok(items.every(item => item.assignee_id === null && item.due_date === null));
    const plans = await sql`select name,due_date from milestone where project_id=${created.project.id}`;
    assert.equal(plans.length, payload.milestones!.length);
    assert.ok(plans.every(item => item.due_date === null));
  }
  await templates.updateTemplate(actor, custom!.id, { name: "自定义改名" });
  assert.equal((await templates.getTemplate(actor, custom!.id)).name, "自定义改名");
  await templates.deleteTemplate(actor, custom!.id);
  await assert.rejects(templates.getTemplate(actor, custom!.id), { code: "FORBIDDEN" });
  // 已有数据库若碰巧占用固定 ID，必须报冲突，不得静默覆盖该行。
  const collision = examples[0]!;
  await db.insert(projectTemplate).values({ id: collision.id, name: "已有冲突数据", payload: {} });
  await assert.rejects(templates.listTemplates(actor), { code: "CONFLICT" });
  await assert.rejects(templates.getTemplate(actor, collision.id), { code: "CONFLICT" });
  assert.equal((await db.select().from(projectTemplate).where(eq(projectTemplate.id, collision.id)))[0]!.name, "已有冲突数据");
  console.log("PASS 首次使用示例：真实创建、有限内容、权限、只读、自定义模板与 ID 冲突保护");
} finally { await sql.end({ timeout: 5 }); }

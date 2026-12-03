import "./_env.ts";
/** Real persisted confirmation card: themes, languages, keyboard and emulated touch. */
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdir, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { chromium } from "playwright";
import { eq } from "drizzle-orm";
import { db, sql } from "../src/db/index.ts";
import { member, workItem } from "../src/db/schema.ts";
import { loadActor } from "../src/server/auth/actor-loader.ts";
import { createProject } from "../src/server/services/project.service.ts";
import { createConversation } from "../src/server/services/rag-conversation.service.ts";
import * as messages from "../src/server/repos/rag-conversation.repo.ts";
import { assistantRegistry } from "../src/server/services/assistant-tools.ts";
import { assistantCodeAccess } from "../src/server/services/code-mode-access.ts";
import { AssistantCodeTools } from "../src/server/services/assistant-code-mode.ts";
import { validateAssistantExecutions } from "../src/server/repos/code-mode.repo.ts";

assert.ok(process.env.FERONAVI_TEST_DIRECTORY && process.env.BASE, "只在隔离浏览器runner运行");
const out = process.env.CODE_MODE_UI_OUT ?? ".cache/code-mode-20261127/ui", results = [];
await mkdir(out, { recursive: true });
const [person] = await db.select().from(member).where(eq(member.username, "demo"));
const actor = await loadActor(person.id);
const project = await createProject(actor, { key: `C${Date.now().toString(36).toUpperCase()}`, name: "Code Mode界面验收" });
const conversation = await createConversation(actor, { projectId: project.id, toolMode: "code" });
const requestId = randomUUID();
const message = await messages.insertMessage({ conversationId: conversation.id, requestId, question: "请准备两个任务，并在我核对完整计划后创建" });
const access = await assistantCodeAccess({ actor, projectIds: [project.id], check: async () => {} }, { namespace: conversation.id, tools: await assistantRegistry() });
const tools = new AssistantCodeTools(access, { persistent: true, namespace: `${conversation.id}:${requestId}` });
await tools.invoke("code_search", { names: ["workitem.create"] });
await tools.invoke("code_execute", { code: 'const p=await api.propose("workitem.create",{projectId:input.projectId,type:"TASK",title:input.title});await api.propose("workitem.create",{projectId:input.projectId,type:"SUBTASK",title:"界面验收子任务",parentId:api.ref(p,["id"])});return true;', input: { projectId: project.id, title: '<img src=x onerror="window.codePlanInjected=true">' } });
await db.transaction(async () => {
  await validateAssistantExecutions(access.principal, tools.executions);
  await messages.updateMessage(message.id, { status: "completed", reply: { ok: true, answer: "请核对全部步骤后确认", citations: [], mode: "none", scope: { projectIds: [project.id], projectCount: 1 }, codeExecutions: tools.executions } });
});
const browser = await chromium.launch({ channel: "chrome" });
try {
  for (const locale of ["zh-CN", "en-US"]) for (const theme of ["light", "dark"]) {
    const mobile = theme === "dark", context = await browser.newContext({ viewport: mobile ? { width: 390, height: 844 } : { width: 1440, height: 1000 }, locale, colorScheme: theme, isMobile: mobile, hasTouch: mobile });
    const page = await context.newPage();
    try {
      await context.addCookies([{ name: "feronavi_theme", value: theme, domain: "127.0.0.1", path: "/" }]);
      const login = await context.request.post(`${process.env.BASE}/api/v1/auth/login`, { data: { username: "demo", password: "demo-password-12345" } });
      assert.equal(login.status(), 200);
      const session = await login.json();
      const preferences = await context.request.put(`${process.env.BASE}/api/v1/me/preferences`, { data: { locale }, headers: { "x-csrf-token": decodeURIComponent(session.csrfToken) } });
      assert.ok(preferences.ok(), "账号语言更新");
      await page.goto(`${process.env.BASE}/assistant?conversation=${conversation.id}`);
      const card = page.locator(".assistant-code-plan");
      await card.locator(".assistant-code-steps li").nth(1).waitFor();
      assert.equal(await card.locator(".assistant-code-steps li").count(), 2);
      assert.equal(await card.locator("img").count(), 0, "计划数据按文本渲染");
      assert.equal(await page.evaluate(() => window.codePlanInjected), undefined);
      const checkbox = card.getByRole("checkbox");
      const confirm = card.getByRole("button", { name: locale === "zh-CN" ? "确认整个计划" : "Confirm entire plan", exact: true });
      assert.equal(await confirm.isEnabled(), false, "必须先核对完整计划");
      assert.equal(await page.evaluate(() => document.documentElement.scrollWidth > innerWidth + 1), false, "无页面横向溢出");
      await page.addScriptTag({ path: createRequire(import.meta.url).resolve("axe-core/axe.min.js") });
      const accessibility = await page.evaluate(async () => window.axe.run(".assistant-code-plan", { runOnly: { type: "tag", values: ["wcag2a", "wcag2aa", "wcag21aa"] } }));
      await writeFile(`${out}/${locale}-${theme}-axe.json`, JSON.stringify(accessibility.violations, null, 2));
      assert.equal(accessibility.violations.length, 0, "确认卡WCAG AA");
      await card.scrollIntoViewIfNeeded();
      await page.screenshot({ path: `${out}/${locale}-${theme}.png`, fullPage: true });
      if (mobile) await checkbox.tap();
      else { await checkbox.focus(); await page.keyboard.press("Space"); }
      assert.equal(await confirm.isEnabled(), true);
      if (locale === "en-US" && mobile) {
        await confirm.tap();
        await card.getByRole("status").filter({ hasText: "All steps verified" }).waitFor();
        const items = await db.select().from(workItem).where(eq(workItem.projectId, project.id));
        assert.equal(items.length, 2);
        assert.equal(items.find(item => item.type === "SUBTASK").parentId, items.find(item => item.type === "TASK").id);
        await page.reload(); await card.getByRole("status").filter({ hasText: "All steps verified" }).waitFor();
        assert.equal(await card.getByRole("checkbox").count(), 0);
        await page.screenshot({ path: `${out}/confirmed-mobile.png`, fullPage: true });
      }
      results.push({ locale, theme, viewport: mobile ? "390x844" : "1440x1000", interaction: mobile ? "Chromium emulated touch" : "keyboard Space", passed: true });
    } finally { await context.close(); }
  }
  console.log("PASS 真实完整计划确认卡：中英双语、明暗主题、移动端、键盘、模拟触控、文本安全、WCAG AA、真实确认与刷新回执");
} finally { await writeFile(`${out}/report.json`, JSON.stringify({ physicalDevice: "not tested", results }, null, 2)); await browser.close(); await sql.end(); }

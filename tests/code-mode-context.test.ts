// @vitest-environment node
import { expect, it } from "vitest";
import { CodeExecutionContext, withCodeContext } from "../src/server/application/code-mode/context.ts";
import { CodeBudget } from "../src/server/application/code-mode/budget.ts";
import { invokeCapability, readCapabilitySnapshot } from "../src/server/application/tool-gateway.ts";
import type { ToolCtx, ToolDef } from "../src/server/application/capabilities/tools.ts";
const tool: ToolDef = { name: "fixture.read", description: "read", kind: "read", inputSchema: { type: "object" }, outputSchema: { type: "object" }, handler: async () => ({ ok: true }) };
const access = { authorize: async () => ({} as ToolCtx), revalidate: async () => {} };
it("每次执行只携带自己的读取事实，整轮仍累计预算、资源和未完成状态", async () => {
  const turn = new CodeExecutionContext(new CodeBudget(2));
  const first = turn.fork();
  await withCodeContext(first, () => invokeCapability(access, { ...tool, name: "page.list", handler: async () => ({ pages: [{ id: "old" }] }) }, {}));
  const second = turn.fork();
  expect(second.facts).toEqual([]);
  expect(second.reads).toEqual([]);
  await withCodeContext(second, () => invokeCapability(access, { ...tool, name: "page.list", handler: async () => ({ pages: [{ id: "new" }] }) }, {}));
  expect(first.reads[0]?.resources).toEqual([{ kind: "page", id: "old" }]);
  expect(second.reads[0]?.resources).toEqual([{ kind: "page", id: "new" }]);
  expect(turn.reads[0]?.resources).toEqual([{ kind: "page", id: "old" }, { kind: "page", id: "new" }]);
  expect(turn.facts).toHaveLength(2);
  expect(first.facts).toHaveLength(1);
  expect(second.facts).toHaveLength(1);
  expect(turn.facts).toEqual([...first.facts, ...second.facts]);
  await expect(withCodeContext(second, () => invokeCapability(access, tool, {}))).rejects.toHaveProperty("code", "CALL_BUDGET_EXCEEDED");
  second.record("fixture.read", {}, null, new Error("failed"));
  expect(turn.incomplete).toBe(true);
  expect(first.incomplete).toBe(false);
  expect(turn.budget.used).toBe(2);
});
it("执行作用域保留整轮身份策略绑定和实际宿主等待", async () => {
  const turn = new CodeExecutionContext();
  turn.fork().bindActorPolicy("original");
  expect(() => turn.fork().bindActorPolicy("changed")).toThrow("POLICY_CHANGED");
  const finish = turn.fork().begin();
  expect(turn.pending).toBe(1);
  let drained = false;
  const pending = turn.drain().then(() => { drained = true; });
  await new Promise(resolve => setImmediate(resolve));
  expect(drained).toBe(false);
  finish(); finish(); await pending;
  expect(turn.pending).toBe(0);
});
it.each([
  ["游标仍有后续页", { limit: 1 }, { items: [{ id: "a" }], nextCursor: 2 }, false, { returned: 1, nextCursor: 2, limit: 1 }],
  ["游标末页不能冒充整个集合", { before: 2, limit: 1 }, { items: [{ id: "b" }], nextCursor: null }, false, { returned: 1, before: 2, nextCursor: null }],
  ["首个空游标页确实完整", { limit: 1 }, { items: [], nextCursor: null }, true, { returned: 0, nextCursor: null }],
  ["成员列表仍有后续页", { page: 1, pageSize: 1 }, { members: [{ id: "a" }], page: 1, pageSize: 1, hasMore: true }, false, { returned: 1, hasMore: true }],
  ["成员末页保留覆盖不足", { page: 2, pageSize: 1 }, { members: [{ id: "b" }], page: 2, pageSize: 1, hasMore: false }, false, { returned: 1, page: 2, hasMore: false }],
  ["偏移分页仍有后续行", { offset: 0, limit: 1 }, { rows: [{ id: "a" }], offset: 0, limit: 1, hasMore: true }, false, { returned: 1, offset: 0, hasMore: true }],
  ["偏移末页不能冒充整个集合", { offset: 2, limit: 1 }, { rows: [{ id: "c" }], offset: 2, limit: 1, hasMore: false }, false, { returned: 1, offset: 2, hasMore: false }],
  ["错误报告仍有后续页", { offset: 0 }, { rows: [], offset: 0, hasMore: false, errorReport: [{ error: "fixture" }], errorOffset: 0, errorHasMore: true }, false, { errorReturned: 1, errorHasMore: true }],
  ["错误报告末页保留覆盖不足", { offset: 0 }, { rows: [], offset: 0, hasMore: false, errorReport: [], errorOffset: 1, errorHasMore: false }, false, { errorReturned: 0, errorOffset: 1 }],
  ["首个完整偏移页保持完整", { offset: 0 }, { rows: [{ id: "a" }], offset: 0, hasMore: false, errorReport: [], errorOffset: 0, errorHasMore: false }, true, { returned: 1, hasMore: false }],
] as const)("宿主分页事实：%s", (_title, parameters, value, complete, pagination) => {
  const context = new CodeExecutionContext();
  context.record("fixture.read", parameters, value);
  expect(context.facts[0]).toMatchObject({ complete, pagination });
  expect(context.incomplete).toBe(!complete);
  expect(context.facts[0]!.pagination).not.toHaveProperty("total");
});
it("受控文件水合计数但仅观测安全元数据，原始内容不进入执行事实", async () => {
  const context = new CodeExecutionContext(new CodeBudget(1));
  const file = { filename: "file.txt", contentBase64: "private".repeat(100000) };
  const result = await withCodeContext(context, () => readCapabilitySnapshot("attachment.upload", { artifactId: "file" }, async () => file, "prepare", value => ({ filename: value.filename, sizeBytes: Buffer.byteLength(value.contentBase64, "base64") })));
  expect(result).toBe(file);
  expect(context.budget.used).toBe(1);
  expect(context.facts).toHaveLength(1);
  expect(context.facts[0]!.bytes).toBeLessThan(100);
  expect(JSON.stringify(context.facts)).not.toContain("private");
});
it("同一查询后续返回的新资源也进入历史权限依据", () => {
  const context = new CodeExecutionContext();
  context.captureRead("page.list", { projectId: "p" }, { pages: [{ id: "page1" }] });
  context.captureRead("page.list", { projectId: "p" }, { pages: [{ id: "page2" }] });
  expect(context.reads).toHaveLength(1);
  expect(context.reads[0]!.resources).toEqual([{ kind: "page", id: "page1" }, { kind: "page", id: "page2" }]);
});
it("直接业务快照与网关调用共用额度，失败快照不退预算", async () => {
  const context = new CodeExecutionContext(new CodeBudget(2));
  await withCodeContext(context, () => readCapabilitySnapshot("workitem.get", { workItemId: "id" }, async () => ({ id: "id" })));
  await expect(withCodeContext(context, () => readCapabilitySnapshot("workitem.get", { workItemId: "id" }, async () => { throw Error("unavailable"); }))).rejects.toThrow("unavailable");
  await expect(withCodeContext(context, () => invokeCapability(access, tool, {}))).rejects.toMatchObject({ code: "CALL_BUDGET_EXCEEDED" });
  expect(context.facts.map(fact => fact.phase)).toEqual(["verify", "verify"]);
  expect(context.incomplete).toBe(true);
});
it("同一轮多个脚本共用业务调用预算", async () => {
  const context = new CodeExecutionContext(new CodeBudget(1));
  await withCodeContext(context, () => invokeCapability(access, tool, {}));
  await expect(withCodeContext(context, () => invokeCapability(access, tool, {}))).rejects.toMatchObject({ code: "CALL_BUDGET_EXCEEDED" });
  expect(context.facts).toHaveLength(1);
});
it("宿主失败事实不因脚本捕获错误消失", async () => {
  const context = new CodeExecutionContext();
  await withCodeContext(context, async () => {
    try { await invokeCapability(access, { ...tool, handler: async () => { throw Error("secret"); } }, {}); } catch { /* script catches */ }
  });
  expect(context.incomplete).toBe(true);
  expect(context.facts[0]?.error).toMatchObject({ code: "INTERNAL" });
  expect(JSON.stringify(context.facts)).not.toContain("secret");
});
it("网关有界转换领域Date和undefined并拒绝过大的真实结果", async () => {
  const context = new CodeExecutionContext();
  expect(await withCodeContext(context, () => invokeCapability(access, { ...tool, handler: async () => ({ at: new Date("2026-01-01"), omitted: undefined }) }, {}))).toEqual({ at: "2026-01-01T00:00:00.000Z" });
  await expect(withCodeContext(context, () => invokeCapability(access, { ...tool, handler: async () => ({ large: "x".repeat(300000) }) }, {}))).rejects.toMatchObject({ code: "OUTPUT_LIMIT_EXCEEDED" });
});
it("结束沙箱后仍等待实际宿主调用结束", async () => {
  const context = new CodeExecutionContext();
  let release!: () => void;
  const running = withCodeContext(context, () => invokeCapability(access, { ...tool, handler: () => new Promise(resolve => { release = () => resolve({ ok: true }); }) }, {}));
  await new Promise(resolve => setImmediate(resolve));
  let drained = false;
  const settled = context.drain().then(() => { drained = true; });
  await new Promise(resolve => setImmediate(resolve));
  expect(drained).toBe(false);
  release(); await running; await settled;
  expect(drained).toBe(true);
});

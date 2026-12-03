// @vitest-environment node
import { expect, it, vi } from "vitest";
import { invokeCapability } from "../src/server/application/tool-gateway.ts";
import { DomainError } from "../src/shared/errors.ts";
import { CodeBudget } from "../src/server/application/code-mode/budget.ts";
import type { ToolCtx, ToolDef } from "../src/server/application/capabilities/tools.ts";
import { createAgentTools } from "../src/server/application/capabilities/agent-tools.ts";
import { CodeExecutionContext, safeCodeError, withCodeContext } from "../src/server/application/code-mode/context.ts";

vi.mock("../src/db/index.ts", () => ({ db: {}, sql: {} }));
vi.mock("../src/server/services/mcp-client.service.ts", () => ({ assertToolPolicyAllowed: async () => {} }));
const ctx = { token: { tokenId: "token", tier: "READ_ONLY", projectWhitelist: [] } } as ToolCtx;
const tool: ToolDef = { name: "fixture.read", description: "fixture", kind: "read",
  inputSchema: { type: "object", properties: {}, additionalProperties: false },
  outputSchema: { type: "object", properties: { ok: { type: "boolean" } }, required: ["ok"] },
  handler: async () => ({ ok: true }),
};
const access = { authorize: async () => ctx, revalidate: async () => {}, observe: () => {} };
it("真实能力输出不符契约时拒绝", async () => {
  await expect(invokeCapability(access, { ...tool, handler: async () => ({ missing: true }) }, {})).rejects.toMatchObject({ code: "INTERNAL" });
});
it("输出进入调用者前重新授权", async () => {
  let revoked = false;
  await expect(invokeCapability({ ...access, revalidate: async () => { if (revoked) throw Error("revoked"); } },
    { ...tool, handler: async () => { revoked = true; return { ok: true }; } }, {})).rejects.toThrow("revoked");
});
it("尝试失败也占用共享预算", async () => {
  const budget = new CodeBudget(1);
  await expect(invokeCapability({ ...access, authorize: async () => { throw Error("denied"); } }, tool, {}, budget)).rejects.toThrow("denied");
  await expect(invokeCapability(access, tool, {}, budget)).rejects.toMatchObject({ code: "CALL_BUDGET_EXCEEDED" });
});
it("网关不接受未经契约校验的业务参数", async () => {
  await expect(invokeCapability(access, tool, { injected: true })).rejects.toMatchObject({ code: "VALIDATION" });
});
it("使用真实能力handler，观测失败不影响结果", async () => {
  const reply = await invokeCapability({ ...access, observe: () => { throw Error("telemetry"); } }, tool, {});
  expect(reply).toEqual({ ok: true });
});
function aggregateFixture() {
  const names = ["project.get", "project.members", "meta.workflow", "meta.fields", "customField.definitions", "plan.listIterations", "plan.listMilestones", "plan.listReleases", "plan.listModules", "workitem.list"];
  const children = names.map(name => ({ ...tool, name, inputSchema: { type: "object" }, outputSchema: { type: "object" }, handler: async () => ({ id: "11111111-1111-4111-8111-111111111111", members: [], iterations: [], releases: [], milestones: [], modules: [] }) }));
  return { children, aggregate: createAgentTools(() => children).find(tool => tool.name === "project.context")! };
}
it("聚合读取的每个子能力也通过统一网关计入业务预算", async () => {
  const { aggregate } = aggregateFixture();
  const context = new CodeExecutionContext(new CodeBudget(1));
  await expect(withCodeContext(context, () => invokeCapability(access, aggregate, { projectId: "11111111-1111-4111-8111-111111111111" }))).rejects.toMatchObject({ code: "CALL_BUDGET_EXCEEDED" });
});
it("聚合读取的十个子能力逐次授权并保存真实调用事实", async () => {
  const { aggregate } = aggregateFixture(), context = new CodeExecutionContext();
  const authorized: string[] = [];
  await withCodeContext(context, () => invokeCapability({ ...access, authorize: async tool => { authorized.push(tool.name); return ctx; } }, aggregate, { projectId: "11111111-1111-4111-8111-111111111111" }));
  expect(context.budget.used).toBe(11);
  expect(authorized).toHaveLength(11);
  expect(context.facts.map(fact => fact.toolName)).toEqual(expect.arrayContaining(["project.context", "project.get", "workitem.list"]));
});
it("聚合读取不能掩盖子能力输出不符合契约或输出时撤权", async () => {
  const { aggregate, children } = aggregateFixture();
  children[1]!.outputSchema = { type: "object", required: ["missing"] };
  await expect(invokeCapability(access, aggregate, { projectId: "11111111-1111-4111-8111-111111111111" })).rejects.toMatchObject({ code: "INTERNAL" });
  const fixture = aggregateFixture();
  await expect(invokeCapability({ ...access, revalidate: async tool => { if (tool.name === "project.members") throw new Error("revoked"); } }, fixture.aggregate, { projectId: "11111111-1111-4111-8111-111111111111" })).rejects.toThrow("revoked");
});

it("参数失败事实给出当前契约的允许字段与必填字段，不能回显错误参数和值", async () => {
  const context = new CodeExecutionContext();
  const definition = { ...tool, inputSchema: { type: "object", properties: { workItemId: { type: "string", format: "uuid" } }, required: ["workItemId"], additionalProperties: false } };
  const error = await withCodeContext(context, () => invokeCapability(access, definition, { privateId: "private-business-value" })).catch(error => error);
  expect(error).toHaveProperty("code", "VALIDATION");
  expect(context.facts[0]?.error).toMatchObject({ code: "VALIDATION", phase: "parameters", parameterIssue: {
    toolName: "fixture.read", fields: ["workItemId"], required: ["workItemId"], complete: true,
  } });
  expect(JSON.stringify(context.facts)).not.toContain("privateId");
  expect(JSON.stringify(context.facts)).not.toContain("private-business-value");
});
it("业务校验拒绝不伪装成参数结构诊断", async () => {
  const context = new CodeExecutionContext();
  await withCodeContext(context, () => invokeCapability(access, { ...tool, handler: async () => { throw new DomainError("VALIDATION", "业务状态不合法", { parameterIssue: { toolName: "fake", fields: ["private"] } }); } }, {})).catch(() => {});
  expect(context.facts[0]?.error).not.toHaveProperty("parameterIssue");
  expect(safeCodeError(new DomainError("VALIDATION", "private", { parameterIssue: { toolName: "fake" } }))).not.toHaveProperty("parameterIssue");
});

it("复杂根契约的诊断提示补查完整Schema，字段清单不误报完整", async () => {
  const context = new CodeExecutionContext();
  const definition = { ...tool, inputSchema: { $ref: "#/$defs/input", $defs: { input: { type: "object", properties: { workItemId: { type: "string" } }, required: ["workItemId"] } } } };
  await withCodeContext(context, () => invokeCapability(access, definition, {})).catch(() => {});
  expect(context.facts[0]?.error?.parameterIssue?.complete).toBe(false);
});

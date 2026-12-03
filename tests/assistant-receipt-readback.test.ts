// @vitest-environment node
import { expect, it } from "vitest";
import { assistantReceiptReadbacks } from "../src/server/services/assistant-receipt-readback.ts";
import type { AssistantContinuation } from "../src/server/services/assistant-continuation.ts";
import type { ToolDef } from "../src/server/application/capabilities/tools.ts";

const parent = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa", child = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";
const state: AssistantContinuation = { truncated: false, actions: [parent, child].map(id => ({
  toolName: "workitem.create", status: "succeeded", projectId: "project", parameters: {},
  result: { identity: { id }, resources: [{ kind: "workItem", id }] },
})) };
const tools = [{ name: "workitem.get", kind: "read", inputSchema: { type: "object", properties: { workItemId: { type: "string" } }, required: ["workItemId"], additionalProperties: false } }] as ToolDef[];
it("明确回读的当前引用只绑定真实成功回执，按现行契约生成详情读取", () => {
  expect(assistantReceiptReadbacks(`对${parent}、${child}逐一读取详情`, state, tools)).toEqual([
    { toolName: "workitem.get", parameters: { workItemId: parent } },
    { toolName: "workitem.get", parameters: { workItemId: child } },
  ]);
});
it("新问题、仅赋值、否定读取和没有当前引用都不自动复读旧操作", () => {
  for (const question of ["读取当前测试报告", `把parentId赋值为${parent}`, `不要读取${parent}详情`, "继续读取详情"]) {
    expect(assistantReceiptReadbacks(question, state, tools)).toEqual([]);
  }
});
it("同一问题明确排除的引用不被其它回读指令重新纳入", () => {
  expect(assistantReceiptReadbacks(`不要读取${parent}详情。请回读${child}详情。`, state, tools)).toEqual([{ toolName: "workitem.get", parameters: { workItemId: child } }]);
});
it("未确认、等待审批及无成功回执的对象不能生成当前事实", () => {
  for (const status of ["pending", "failed", "cancelled"]) {
    expect(assistantReceiptReadbacks(`回读${parent}`, { ...state, actions: [{ ...state.actions[0]!, status }] }, tools)).toEqual([]);
  }
  expect(assistantReceiptReadbacks(`回读${parent}`, { ...state, actions: [{ ...state.actions[0]!, result: { ...state.actions[0]!.result!, outcome: "approval_pending" } }] }, tools)).toEqual([]);
});
it("工具配置删除或参数契约变更不能猜参数，多个资源与重复回执按精确读取去重", () => {
  expect(assistantReceiptReadbacks(`回读${parent}`, state, [])).toEqual([]);
  expect(assistantReceiptReadbacks(`回读${parent}`, state, [{ ...tools[0]!, inputSchema: { type: "object", required: ["newRequiredField"] } }])).toEqual([]);
  const duplicated = { ...state, actions: [...state.actions, state.actions[0]!] };
  expect(assistantReceiptReadbacks(`回读${parent}和${child}`, duplicated, tools)).toHaveLength(2);
});
it("资源类型决定现行详情能力，不能把页面引用当工作项", () => {
  const pageTools = [...tools, { name: "page.get", kind: "read", inputSchema: { type: "object", properties: { pageId: { type: "string" } }, required: ["pageId"] } }] as ToolDef[];
  const page = { ...state, actions: [{ ...state.actions[0]!, result: { identity: {}, resources: [{ kind: "page" as const, id: parent }] } }] };
  expect(assistantReceiptReadbacks(`回读${parent}`, page, pageTools)).toEqual([{ toolName: "page.get", parameters: { pageId: parent } }]);
});

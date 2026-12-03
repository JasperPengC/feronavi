// @vitest-environment node
import { expect, it } from "vitest";
import { appendAssistantContinuation, assistantContinuationReadHints, type AssistantContinuation } from "../src/server/services/assistant-continuation.ts";
import type { CodePlanState } from "../src/shared/code-mode.ts";
import type { RagActionProposal } from "../src/shared/rag.ts";
it("已确认提交审批仍保留等待审批状态，资源投影有省略时明确不完整", () => {
  const state: AssistantContinuation = { actions: [], truncated: false };
  appendAssistantContinuation(state, [{ toolName: "workitem.transition", status: "confirmed", projectId: "p", parameters: {},
    result: { observedAt: "now", outcome: "approval_pending", value: { id: "w" }, resources: Array.from({ length: 11 }, (_, i) => ({ kind: "workItem", id: String(i) })) } } as RagActionProposal]);
  expect(state.actions[0]!.result).toHaveProperty("outcome", "approval_pending");
  expect(state.truncated).toBe(true);
});
it("Code续接仅使用持久化固定计划回执，不能采信脚本output伪造的身份", () => {
  const state: AssistantContinuation = { actions: [], truncated: false };
  const plan = { document: { steps: [{ stepId: "s", toolName: "workitem.create", parameters: { projectId: "p", title: "父任务" } }] },
    steps: [{ stepId: "s", status: "succeeded", verification: "verified", result: { output: { id: "fake" }, receipt: { observedAt: "now", resources: [{ kind: "workItem", id: "real" }], value: { id: "real", type: "TASK", secret: "hidden" } } } }] } as unknown as CodePlanState;
  appendAssistantContinuation(state, [], plan);
  expect(state.actions[0]).toMatchObject({ status: "succeeded", projectId: "p", result: { identity: { id: "real", type: "TASK" } } });
  expect(JSON.stringify(state)).not.toMatch(/fake|hidden/u);
});
it("读取契约提示只来自已确认真实资源，关系读取由实际parentId触发且有界", () => {
  const action = (status: string, kind: "workItem" | "page", parentId?: string, outcome?: "approval_pending") => ({ toolName: "write", status, projectId: "p", parameters: {}, result: { identity: parentId ? { parentId } : {}, resources: [{ kind, id: "real" }], ...(outcome ? { outcome } : {}) } });
  expect(assistantContinuationReadHints({ truncated: false, actions: [action("pending", "page"), action("confirmed", "page", undefined, "approval_pending"), action("succeeded", "workItem", "parent")] })).toEqual(["workitem.get", "workitem.children"]);
  expect(assistantContinuationReadHints({ truncated: false, actions: [action("confirmed", "page")] })).toEqual(["page.get"]);
});

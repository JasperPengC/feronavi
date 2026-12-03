// @vitest-environment node
import { expect, it, vi } from "vitest";
vi.mock("../src/db/index.ts", () => ({ db: {}, sql: {} }));
import { codeCommitCallBound as calculateBound, type CodeCommitReadBaseline } from "../src/server/application/code-mode/commit-budget.ts";
import { codeStepExecutor } from "../src/server/application/code-mode/plans.ts";
import type { RagActionProposal } from "../src/shared/rag.ts";
import type { CodePreparedStep } from "../src/shared/code-mode.ts";
import { ASSISTANT_WORKFLOW_CONTRACTS } from "../src/server/services/assistant-workflow-contracts.ts";
import { ASSISTANT_WRITE_TOOLS } from "../src/server/services/assistant-tool-catalogue.ts";
import { assistantClosureReads } from "../src/server/services/assistant-closure.ts";
const action = (toolName: string, parameters: Record<string, unknown>, observations: unknown[] = []) => ({ toolName, projectId: "project", parameters, observations, resources: [] }) as unknown as RagActionProposal;
const codeCommitCallBound = (proposal: RagActionProposal) => calculateBound(proposal, (proposal.observations ?? []) as unknown as CodeCommitReadBaseline[]);
it("创建父任务和有父依赖的子任务按授权、写入及权威回读分别预留", () => {
  expect(codeCommitCallBound(action("workitem.create", { projectId: "project", title: "parent" }))).toBe(2);
  expect(codeCommitCallBound(action("workitem.create", { projectId: "project", parentId: "parent", title: "child" }))).toBe(5);
});
it("更新和审批流转覆盖目标校验、两次授权及审批待处理分支", () => {
  expect(codeCommitCallBound(action("workitem.update", { projectId: "project", workItemId: "item" }))).toBe(6);
  expect(codeCommitCallBound(action("workitem.transition", { projectId: "project", workItemId: "item" }))).toBe(9);
});
it("延迟更新目标和评论回读也有资源读取上界", () => {
  expect(calculateBound(action("workitem.update", { projectId: "project", workItemId: { $codeRef: { stepId: "parent", path: ["id"] } } }), [], true)).toBe(7);
  expect(codeCommitCallBound(action("workitem.comment", { projectId: "project", workItemId: "item", body: "comment" }))).toBe(7);
});
it("恢复文档的前后page.get包含交付ACL复核所需调用", () => {
  const parameters = { pageId: "page", revisionId: "revision" };
  const observations = [{ toolName: "page.get", parameters: { pageId: "page" }, value: {} }];
  const proposal = { ...action("page.restore", parameters, observations), resources: [{ kind: "page", id: "page" }] } as RagActionProposal;
  expect(codeCommitCallBound(proposal)).toBeGreaterThanOrEqual(13);
});
it("每项已开放写能力均能推导提交上界或明确拒绝超额，不遗漏新建结果形状", () => {
  const identity = "00000000-0000-4000-8000-000000000001";
  const value = { id: identity, projectId: identity, memberId: identity, targetType: "WORK_ITEM", targetId: identity, total: 1, pageSize: 100 };
  const args: Record<string, unknown> = Object.fromEntries(["projectId", "templateId", "memberId", "workflowId", "stateId", "transitionId", "ruleId", "batchId", "formId", "submissionId", "todoId", "timeBlockId", "focusSessionId", "targetId", "attachmentId", "fieldId", "policyId", "savedViewId", "dashboardId", "widgetId", "portfolioId", "roleId", "assignmentId", "departmentId", "positionId", "teamId", "workItemId", "fromWorkItemId", "toWorkItemId", "ideaId", "milestoneId", "iterationId", "releaseId", "moduleId", "commentId", "relationId", "timeLogId", "approvalId", "targetIterationId", "parentId"].map(key => [key, identity]));
  Object.assign(args, { targetType: "WORK_ITEM", ids: [identity], pageSize: 100, startAt: "2026-11-15T10:00:00Z", endAt: "2026-11-15T11:00:00Z", scopeType: "PROJECT" });
  for (const name of ASSISTANT_WRITE_TOOLS) {
    const before = ASSISTANT_WORKFLOW_CONTRACTS[name]?.before(args, identity) ?? assistantClosureReads(name, args, identity, []) ?? [];
    const proposal = { ...action(name, args), observations: before.map(read => ({ ...read, value })) } as unknown as RagActionProposal;
    try { expect(codeCommitCallBound(proposal), name).toBeGreaterThan(0); }
    catch (error) { expect((error as { code: string }).code, name).toBe("CALL_BUDGET_EXCEEDED"); }
  }
});
it("实际commit预检使用领域读取上界，不由准备期间的计数猜测", () => {
  const prepared = { toolName: "workitem.update", preparation: { action: action("workitem.update", { workItemId: "item" }), cost: 0 } } as unknown as CodePreparedStep;
  expect(codeStepExecutor.commitCost(prepared)).toBe(6);
});
it("分页前提和新增想法后的回读依据total及pageSize预留，超32即禁止启动", () => {
  const parameters = { projectId: "project", pageSize: 100 };
  const observed = [{ toolName: "idea.list", parameters, value: { total: 100, items: [] } }];
  expect(codeCommitCallBound(action("idea.submit", { projectId: "project" }, observed))).toBe(7);
  expect(() => codeCommitCallBound(action("idea.submit", { projectId: "project" }, [{ ...observed[0], value: { total: 3000 } }]))).toThrow("CALL_BUDGET_EXCEEDED");
});
it("分页观测参数字段顺序变化不能丢失已知total", () => {
  const observation = { toolName: "idea.list", parameters: { pageSize: 100, projectId: "project" }, value: { total: 1500 } };
  expect(() => codeCommitCallBound(action("idea.submit", { projectId: "project" }, [observation]))).toThrow("CALL_BUDGET_EXCEEDED");
});
it("结束一个小迭代并结转到固定目标不会被重复授权快照挤出32次预算", () => {
  const parameters = { iterationId: "source", targetIterationId: "target" };
  const observations = [
    { toolName: "plan.getIteration", parameters: { iterationId: "source" }, value: {} },
    { toolName: "workitem.list", parameters: { projectId: "project", iterationId: "source", pageSize: 100 }, value: { total: 1 } },
    { toolName: "plan.getIteration", parameters: { iterationId: "target" }, value: {} },
  ];
  const proposal = { ...action("plan.completeIteration", parameters, observations), resources: [{ kind: "iteration", id: "source" }, { kind: "iteration", id: "target" }] } as RagActionProposal;
  expect(codeCommitCallBound(proposal)).toBeLessThanOrEqual(32);
});
it("建立两个真实工作项的依赖可在32次预算内完成全部前后读取", () => {
  const parameters = { fromWorkItemId: "source", toWorkItemId: "target", type: "BLOCKED_BY" };
  const resources = [{ kind: "workItem", id: "source" }, { kind: "workItem", id: "target" }] as const;
  const observations = [
    { toolName: "workitem.relations", parameters: { workItemId: "source" }, value: {} },
    { toolName: "workitem.relations", parameters: { workItemId: "target" }, value: {} },
    { toolName: "workitem.get", parameters: { workItemId: "source" }, value: {} },
    { toolName: "workitem.get", parameters: { workItemId: "target" }, value: {} },
  ];
  expect(codeCommitCallBound({ ...action("workitem.link", parameters, observations), resources: [...resources] })).toBeLessThanOrEqual(32);
});

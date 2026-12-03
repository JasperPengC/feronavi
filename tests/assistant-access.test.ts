// @vitest-environment node
import { beforeEach, expect, it, vi } from "vitest";
import type { RagChatResult } from "../src/shared/rag.ts";
const state = vi.hoisted(() => ({ denied: false, policy: vi.fn(), viewProject: null as string | null, viewRead: vi.fn(), items: [{ id: "w", projectId: "p" }] }));
const actor = { memberId: "m", permissions: new Set<string>(), grants: [], mustChangePassword: false } as Parameters<typeof assertAssistantReplyReadable>[0];
vi.mock("../src/server/auth/actor-loader.ts", () => ({ loadActor: async () => ({ memberId: "m", permissions: new Set(), grants: [], mustChangePassword: false }) }));
vi.mock("../src/server/services/assistant-capabilities.ts", () => ({
  assistantCapabilities: () => [{ name: "savedView.get", description: "读取视图", kind: "read", scope: "project-set", inputSchema: { type: "object" }, outputSchema: { type: "object" }, handler: state.viewRead }],
}));
vi.mock("../src/db/index.ts", () => ({
  db: {
    select: () => ({
      from: () => ({ where: async () => state.items }),
    }),
  },
}));
vi.mock("../src/server/services/mcp-client.service.ts", () => ({
  assertToolPolicyAllowed: state.policy,
}));
vi.mock("../src/server/services/work-item.service.ts", () => ({
  getWorkItem: async () => ({ projectId: "p" }),
}));
vi.mock("../src/server/services/mcp-resource.service.ts", () => ({
  projectForMcpResource: async () => state.viewProject,
}));
vi.mock("../src/server/services/wiki.service.ts", () => ({ getPage: vi.fn() }));
import { assertAssistantReplyReadable, assistantReplyReadBound } from "../src/server/services/assistant-access.ts";
import { CodeExecutionContext, withCodeContext } from "../src/server/application/code-mode/context.ts";
import { CodeBudget } from "../src/server/application/code-mode/budget.ts";
import { revalidateCodeRecordContent } from "../src/server/services/code-mode-record-access.ts";
import { codeActorPolicyHash } from "../src/server/application/code-mode/identity.ts";
import { readCapabilitySnapshot } from "../src/server/application/tool-gateway.ts";
import type { CodeAccess, CodeRecordContent } from "../src/server/application/code-mode/types.ts";
beforeEach(() => {
  state.denied = false;
  state.items = [{ id: "w", projectId: "p" }];
  state.viewProject = null;
  state.viewRead.mockReset();
  state.viewRead.mockResolvedValue({ id: "v" });
  state.policy.mockReset();
  state.policy.mockImplementation(async (_token, tool) => {
    if (state.denied && tool === "workitem.update")
      throw Object.assign(new Error("DENY"), { code: "FORBIDDEN" });
  });
});
it("交付预留依据去重后的实际资源及领域回读，工作项批量不随条数膨胀", () => {
  const reply = { evidence: [{ toolName: "workitem.get", projectId: "p", resources: ["a", "b", "a"].map(id => ({ kind: "workItem", id })) }] } as unknown as RagChatResult;
  expect(assistantReplyReadBound(reply)).toBe(1);
  const read = { toolName: "savedView.get", parameters: { savedViewId: "v" } };
  const combined = { evidence: [0, 1].map(() => ({ toolName: "savedView.get", resources: [{ kind: "page", id: "p" }, { kind: "comment", id: "c" }], verificationReads: [read] })) } as unknown as RagChatResult;
  expect(assistantReplyReadBound(combined)).toBe(12); // 两条证据各自page/comment校验5次，saved view回放同次去重2次。
});
it("Code依赖准备后的读取与计划资源统一批量复核，仍能在原32次预算内交付", async () => {
  state.items = [{ id: "w", projectId: "p" }, { id: "other", projectId: "p" }];
  const policyHash = codeActorPolicyHash(actor);
  const context = new CodeExecutionContext();
  context.budget.reserve(18);
  const access = {
    principal: { projectIds: ["p"] }, assistant: { actor },
    tools: [{ name: "workitem.get", kind: "read" }, { name: "workitem.relations", kind: "read" }],
    canDiscover: async () => true, actorPolicyHash: async () => policyHash,
    read: async () => {
      for (let i = 0; i < 3; i++) await readCapabilitySnapshot("workitem.get", {}, async () => ({ projectId: "p" }));
      return {};
    },
  } as unknown as CodeAccess;
  const content = { policy: { version: 1, actorPolicyHash: policyHash, reads: [
    ...["w", "other"].map(id => ({ toolName: "workitem.relations", parameters: { workItemId: id }, resources: [] })),
    ...["w", "other"].map(id => ({ toolName: "workitem.get", parameters: { workItemId: id }, resources: [{ kind: "workItem", id }] })),
  ] }, plan: { document: { steps: [{ stepId: "step", preparation: { action: {
    toolName: "workitem.link", projectId: "p", parameters: {}, targetId: "w", resources: [{ kind: "workItem", id: "other" }],
  } } }] }, steps: [{ stepId: "step", status: "pending" }] } } as unknown as CodeRecordContent;
  await expect(withCodeContext(context, () => revalidateCodeRecordContent(access, actor, content))).resolves.toBeUndefined();
  expect(context.budget.used).toBe(31);
  state.items = [{ id: "w", projectId: "p" }];
  await expect(revalidateCodeRecordContent(access, actor, content)).rejects.toMatchObject({ code: "NOT_FOUND" });
});
it("交付前工作项批量存在性复核消耗共享读取预算，额度不足即停止", async () => {
  const reply = { scope: { projectIds: ["p"] }, evidence: [{ projectId: "p", toolName: "workitem.get", resources: [{ kind: "workItem", id: "w" }] }] } as unknown as RagChatResult;
  const context = new CodeExecutionContext(new CodeBudget(1));
  await withCodeContext(context, () => assertAssistantReplyReadable(actor, reply, ["p"]));
  expect(context.budget.used).toBe(1);
  expect(context.facts).toHaveLength(1);
  await expect(withCodeContext(context, () => assertAssistantReplyReadable(actor, reply, ["p"]))).rejects.toMatchObject({ code: "CALL_BUDGET_EXCEEDED" });
});
it("同次交付的相同领域回读只执行一次，下次交付仍重新读取并拒绝撤权", async () => {
  const read = { toolName: "savedView.get", parameters: { savedViewId: "v" } };
  const reply = { scope: { projectIds: [] }, evidence: [0, 1, 2].map(() => ({
    toolName: read.toolName, scope: { kind: "project-set", projectIds: [] }, resources: [], verificationReads: [read],
  })), actions: [{ toolName: "savedView.create", status: "confirmed", scope: { kind: "project-set", projectIds: [] },
    result: { verificationReads: [read] } }] } as unknown as RagChatResult;
  const context = new CodeExecutionContext();
  await withCodeContext(context, () => assertAssistantReplyReadable(actor, reply, []));
  expect(state.viewRead).toHaveBeenCalledTimes(1);
  expect(context.budget.used).toBe(2); // Current saved-view scope snapshot plus the guarded domain read.
  state.viewRead.mockRejectedValueOnce(Object.assign(Error("revoked"), { code: "FORBIDDEN" }));
  await expect(withCodeContext(context, () => assertAssistantReplyReadable(actor, reply, []))).rejects.toMatchObject({ code: "FORBIDDEN" });
  expect(state.viewRead).toHaveBeenCalledTimes(2);
  expect(context.budget.used).toBe(4);
});
it("领域回读去重区分精确参数，且仍检查每条证据的范围", async () => {
  const evidence = ["a", "b", "a"].map(savedViewId => ({ toolName: "savedView.get", scope: { kind: "project-set", projectIds: [] },
    resources: [], verificationReads: [{ toolName: "savedView.get", parameters: { savedViewId } }] }));
  await assertAssistantReplyReadable(actor, { scope: { projectIds: [] }, evidence } as unknown as RagChatResult, []);
  expect(state.viewRead.mock.calls.map(call => call[1])).toEqual([{ savedViewId: "a" }, { savedViewId: "b" }]);
  await expect(assertAssistantReplyReadable(actor, { scope: { projectIds: [] }, evidence: [...evidence,
    { ...evidence[0], scope: { kind: "project-set", projectIds: ["outside"] } },
  ] } as unknown as RagChatResult, [])).rejects.toMatchObject({ code: "FORBIDDEN" });
});
it("个人视图无项目或已有项目时回读保留全账号令牌，且仍拒绝受限令牌和越界共享视图", async () => {
  const reply = {
    scope: { projectIds: [], projectCount: 0 },
    actions: [{ toolName: "savedView.create", status: "confirmed", scope: { kind: "project-set", projectIds: [] },
      result: { verificationReads: [{ toolName: "savedView.get", parameters: { savedViewId: "v" } }] } }],
  } as unknown as RagChatResult;
  for (const projects of [[], ["p"]]) {
    await expect(assertAssistantReplyReadable(actor, reply, projects)).resolves.toBeUndefined();
    expect(state.viewRead.mock.lastCall?.[0].token.projectWhitelist).toEqual([]);
  }
  await expect(assertAssistantReplyReadable({ memberId: "m" } as never, reply, ["p"], { tokenId: "t", projectWhitelist: ["p"] } as never)).rejects.toMatchObject({ code: "FORBIDDEN" });
  state.viewProject = "outside";
  await expect(assertAssistantReplyReadable({ memberId: "m" } as never, reply, ["p"])).rejects.toMatchObject({ code: "FORBIDDEN" });
  state.viewProject = "p";
  await expect(assertAssistantReplyReadable(actor, reply, ["p"])).resolves.toBeUndefined();
  expect(state.viewRead.mock.lastCall?.[0].token.projectWhitelist).toEqual(["p"]);
});
it.each([false, true])(
  "建议当前领域DENY即拒绝，不由允许的读取证据替代（混合=%s）",
  async (mixed) => {
    const reply = {
      scope: { projectIds: ["p"], projectCount: 1 },
      actions: [
        { id: "a", toolName: "workitem.update", projectId: "p", targetId: "w" },
      ],
      evidence: mixed
        ? [{ toolName: "workitem.get", projectId: "p", resources: [] }]
        : [],
    } as unknown as RagChatResult;
    const token = { tokenId: "t" } as never;
    await expect(
      assertAssistantReplyReadable({} as never, reply, ["p"], token),
    ).resolves.toBeUndefined();
    expect(state.policy).toHaveBeenCalledWith("t", "workitem.update");
    state.denied = true;
    await expect(
      assertAssistantReplyReadable({} as never, reply, ["p"], token),
    ).rejects.toMatchObject({ code: "FORBIDDEN" });
  },
);
it("project.context交付时重新校验所有嵌套读取策略", async () => {
  state.policy.mockImplementation(async (_token, tool) => {
    if (tool === "workitem.list")
      throw Object.assign(new Error("DENY nested"), { code: "FORBIDDEN" });
  });
  const reply = {
    scope: { projectIds: ["p"], projectCount: 1 },
    evidence: [
      {
        id: "e",
        toolName: "project.context",
        projectId: "p",
        observedAt: "now",
        resources: [],
        summary: "context",
      },
    ],
  } as unknown as RagChatResult;
  await expect(
    assertAssistantReplyReadable(
      {} as Parameters<typeof assertAssistantReplyReadable>[0],
      reply,
      ["p"],
      { tokenId: "token" } as Parameters<
        typeof assertAssistantReplyReadable
      >[3],
    ),
  ).rejects.toMatchObject({ code: "FORBIDDEN" });
});

it("project.context最初被拒绝的子区段保持降级，不阻断允许区段交付", async () => {
  state.policy.mockImplementation(async (_token, tool) => {
    if (tool === "customField.definitions")
      throw Object.assign(new Error("DENY field"), { code: "FORBIDDEN" });
  });
  const reply = {
    scope: { projectIds: ["p"], projectCount: 1 },
    evidence: [
      {
        id: "e",
        toolName: "project.context",
        projectId: "p",
        observedAt: "now",
        resources: [],
        summary: "context",
        readTools: ["project.get", "workitem.list"],
      },
    ],
  } as unknown as RagChatResult;
  await expect(
    assertAssistantReplyReadable(
      {} as Parameters<typeof assertAssistantReplyReadable>[0],
      reply,
      ["p"],
      { tokenId: "token" } as Parameters<
        typeof assertAssistantReplyReadable
      >[3],
    ),
  ).resolves.toBeUndefined();
});

it("交付预算包含聚合子读取、令牌页面ACL与评论目标回读", () => {
  const reply = { evidence: [{ toolName: "project.context", resources: [], verificationReads: [
    { toolName: "project.context", parameters: { projectId: "p" } },
    { toolName: "workitem.comments", parameters: { commentId: "c" } },
  ] }] } as unknown as RagChatResult;
  expect(assistantReplyReadBound(reply)).toBe(12);
  expect(assistantReplyReadBound(reply, true)).toBe(14);
});

it("失败恢复复用原权限复核的实时值，不追加读取，撤权仍阻止披露", async () => {
  const policyHash = codeActorPolicyHash(actor);
  let calls = 0, denied = false;
  const access = { principal: { projectIds: ["p"] }, assistant: { actor }, tools: [{ name: "workitem.get", kind: "read" }],
    canDiscover: async () => true, actorPolicyHash: async () => policyHash,
    read: async () => { calls++; if (denied) throw Object.assign(Error("denied"), { code: "FORBIDDEN" }); return { workItem: { id: "w", title: "当前读取结果", projectId: "p" } }; },
  } as unknown as CodeAccess;
  const content = { recoverReads: true, policy: { version: 1, actorPolicyHash: policyHash, reads: [{ toolName: "workitem.get", parameters: { workItemId: "w" }, resources: [{ kind: "workItem", id: "w" }] }] } } as unknown as CodeRecordContent;
  const recovery = await revalidateCodeRecordContent(access, actor, content);
  expect(recovery).toMatchObject({ complete: true, reads: [{ toolName: "workitem.get", value: { workItem: { title: "当前读取结果" } } }] });
  expect(calls).toBe(1);
  denied = true;
  await expect(revalidateCodeRecordContent(access, actor, content)).rejects.toMatchObject({ code: "FORBIDDEN" });
});

it("恢复数据超出完整响应额度时全部省略并标明不完整，权限复核仍执行", async () => {
  const policyHash = codeActorPolicyHash(actor);
  const access = { principal: { projectIds: ["p"] }, assistant: { actor }, tools: [{ name: "workitem.get", kind: "read" }], canDiscover: async () => true,
    actorPolicyHash: async () => policyHash, read: async () => ({ content: "x".repeat(100000) }),
  } as unknown as CodeAccess;
  const recovery = await revalidateCodeRecordContent(access, actor, { recoverReads: true, policy: { version: 1, actorPolicyHash: policyHash, reads: [{ toolName: "workitem.get", parameters: {}, resources: [] }] } });
  expect(recovery).toEqual({ complete: false, reads: [] });
});

// @vitest-environment node
import { beforeEach, expect, it, vi } from "vitest";
import type { Actor } from "../src/server/permission/actor.ts";
const actor = { memberId: "actor", grants: [], permissions: new Set<string>(), mustChangePassword: false } as unknown as Actor;
const state = vi.hoisted(() => ({
  turn: vi.fn(),
  propose: vi.fn(),
  extra: [] as {
    name: string;
    kind: string;
    description: string;
    inputSchema: object;
  }[],
  usage: vi.fn(),
  codeExecute: vi.fn(),
  codeSearch: vi.fn(),
  mode: "vector",
  rawRead: undefined as unknown,
  deliveryCheck: vi.fn(),
  deliveryBound: vi.fn(),
  project: "11111111-1111-4111-8111-111111111111",
  page: "22222222-2222-4222-8222-222222222222",
}));
vi.mock("../src/server/services/code-mode-access.ts", () => ({ assistantCodeAccess: async (_access: unknown, options: { tools: unknown[]; read: (name: string, args: Record<string, unknown>) => Promise<unknown> }) => ({ tools: options.tools, canDiscover: async () => true, read: options.read, check: async () => {} }) }));
vi.mock("../src/server/application/code-mode/service.ts", () => ({ codeMode: { search: state.codeSearch, execute: state.codeExecute } }));
vi.mock("../src/server/auth/actor-loader.ts", () => ({
  loadActor: async () => ({ memberId: "actor", grants: [], permissions: new Set<string>(), mustChangePassword: false }),
}));
vi.mock("../src/server/repos/project.repo.ts", () => ({
  listVisible: async () => ({
    rows: [{ id: state.project, key: "P", name: "Project" }],
    total: 1,
  }),
}));
vi.mock("../src/server/services/knowledge.service.ts", () => ({
  loadChatConfig: async () => ({
    baseUrl: "https://model.example",
    apiKey: "",
    model: "m",
  }),
  searchKnowledgeInProjects: vi.fn(),
}));
vi.mock("../src/server/services/assistant-access.ts", () => ({
  refreshAssistantToken: vi.fn(),
  assertAssistantReplyReadable: state.deliveryCheck,
  assistantReplyReadBound: state.deliveryBound,
}));
vi.mock("../src/server/services/wiki.service.ts", () => ({
  getPage: async () => ({ projectId: state.project }),
}));
vi.mock("../src/server/services/assistant-provider.ts", () => ({
  providerTurn: async (...args: unknown[]) => {
    const hooks = args[3] as { usage?: (attempt: unknown) => Promise<void>; beginAttempt?:()=>Promise<(a:unknown)=>Promise<void>> };
    const report = async(attempt:unknown) => { const finish=await hooks.beginAttempt?.();await hooks.usage?.(attempt);await finish?.({...attempt as object,cancelled:false}); };
    const result = await state.turn(...args.slice(0,3),{...hooks,usage:report});
    await report({ inputTokens: null, outputTokens: null, cachedInputTokens: null, totalTokens: result.usage ?? null, outcome: "completed" });
    return result;
  },
}));
vi.mock("../src/server/services/ai-usage.service.ts",()=>({beginAiCall:async()=>"call",settleAiCall:state.usage}));
vi.mock("../src/server/services/ai-config.service.ts", () => ({
  addUsage: state.usage,
}));
vi.mock("../src/server/services/assistant-tools.ts", () => ({
  proposeAssistantAction: state.propose,
  ASSISTANT_BASE_TOOLS: new Set(["knowledge.search","workitem.update","workitem.deleteTimeLog","testCase.get","testPlan.report","testRun.get"]),
  ASSISTANT_INITIAL_TOOLS: new Set(["knowledge.search","workitem.update","workitem.deleteTimeLog","testCase.get","testPlan.report","testRun.get"]),
  ASSISTANT_QUALITY_READ_TOOLS: new Set(["testCase.get","testPlan.report","testRun.get"]),
  assistantRegistry: async () => [
    ...state.extra,
    {
      name: "knowledge.search",
      kind: "read",
      description: "search",
      inputSchema: {},
    },
  ],
  executeAssistantTool: async (_access: unknown, tool: { inputSchema: object }, parameters: unknown) => {
    const { AjvJsonSchemaValidator } = await import("@modelcontextprotocol/sdk/validation/ajv");
    if (!new AjvJsonSchemaValidator().getValidator(tool.inputSchema)(parameters).valid)
      throw Object.assign(Error("工具参数不合法"), { code: "VALIDATION" });
    return ({
    parameters,
    value: state.rawRead ?? {
      mode: state.mode,
      hits: [
        {
          pageId: state.page,
          title: "source",
          headingPath: null,
          snippet: "fact",
          chunkId: state.page,
          score: 1,
          mode: state.mode,
        },
      ],
    },
    projectId: state.project,
    resources: [],
    });
  },
}));
import { chatRag } from "../src/server/services/rag.service.ts";
it("要求引用项目文档时，无本轮资料读取不能交付模型编造的原文", async () => {
  state.turn.mockReset().mockResolvedValue({ content: "根据《不存在的检查清单》，原文是已经全部验收通过。", calls: [], usage: 5 });
  const reply = await chatRag(actor, { question: "根据项目文档说明发布条件，请引用实际文档原文。", projectIds: [state.project] });
  expect(reply.ok).toBe(false);
  expect(reply.answer).toBeNull();
  expect(reply.citations).toEqual([]);
  expect(reply.note).toMatch(/未.*(?:资料|文档)|没有.*(?:资料|文档)/u);
});
it("文档引用纠正后必须取得本轮真实检索依据", async () => {
  state.turn.mockReset()
    .mockResolvedValueOnce({ content: "引用一份旧文档。", calls: [], usage: 5 })
    .mockResolvedValueOnce({ content: "", calls: [{ id: "source", name: "knowledge_search", arguments: JSON.stringify({ projectId: state.project, q: "发布条件" }) }], usage: 5 })
    .mockResolvedValue({ content: "依据本轮文档：fact。", calls: [], usage: 5 });
  const reply = await chatRag(actor, { question: "根据项目文档说明发布条件，请引用实际文档原文。", projectIds: [state.project] });
  expect(reply).toMatchObject({ ok: true, answer: "依据本轮文档：fact。", mode: "vector" });
  expect(reply.citations[0]).toMatchObject({ pageId: state.page, snippet: "fact" });
});
import { CodeModeError } from "../src/server/application/code-mode/limits.ts";
it("成功空检索可如实回答没有匹配文档", async () => {
  state.rawRead = { mode: "vector", hits: [] };
  state.turn.mockReset()
    .mockResolvedValueOnce({ content: "", calls: [{ id: "empty", name: "knowledge_search", arguments: JSON.stringify({ projectId: state.project, q: "未存在的资料" }) }], usage: 5 })
    .mockResolvedValue({ content: "当前可访问文档中没有匹配结果。", calls: [], usage: 5 });
  const reply = await chatRag(actor, { question: "请搜索项目文档。", projectIds: [state.project] });
  expect(reply).toMatchObject({ ok: true, citations: [] });
  expect(reply.answer).toMatch(/未取得.*文档|没有.*匹配/u);
});
it("空检索后模型继续编造原文时仍以真实无来源结果交付", async () => {
  state.rawRead = { mode: "vector", hits: [] };
  state.turn.mockReset()
    .mockResolvedValueOnce({ content: "", calls: [{ id: "empty", name: "knowledge_search", arguments: JSON.stringify({ projectId: state.project, q: "无结果" }) }], usage: 5 })
    .mockResolvedValue({ content: "根据《虚构文档》原文所有验收已通过。", calls: [], usage: 5 });
  const reply = await chatRag(actor, { question: "请搜索项目文档并引用原文。", projectIds: [state.project] });
  expect(reply).toMatchObject({ ok: true, citations: [] });
  expect(reply.answer).not.toContain("虚构文档");
  expect(reply.answer).toMatch(/无法.*引用/u);
});
it("未取得所需文档时保留已登记建议，但不能交付编造原文", async () => {
  state.extra = [{ name: "workitem.update", kind: "write", description: "update", inputSchema: {} }];
  state.propose.mockResolvedValue({ id: "a", toolName: "workitem.update", status: "pending" });
  state.turn.mockReset()
    .mockResolvedValueOnce({ content: "", calls: [{ id: "proposal", name: "propose_workitem_update", arguments: JSON.stringify({ workItemId: state.page, title: "updated" }) }], usage: 5 })
    .mockResolvedValue({ content: "依据《虚构文档》原文已经准备建议。", calls: [], usage: 5 });
  const reply = await chatRag(actor, { question: "根据项目文档更新任务并引用原文。", projectIds: [state.project] }, undefined, undefined, { persistent: true });
  expect(reply).toMatchObject({ ok: true, actions: [{ id: "a", status: "pending" }] });
  expect(reply.answer).not.toContain("虚构文档");
  expect(reply.answer).toMatch(/尚未.*文档|未.*文档/u);
});
import { readCapabilitySnapshot } from "../src/server/application/tool-gateway.ts";
import { currentCodeContext, withCodeContext } from "../src/server/application/code-mode/context.ts";
it("下一轮保留已校验的问答上下文和独立服务端确认状态，历史不替代实时读取", async () => {
  const history = [{ role: "user" as const, content: "创建父任务" }, { role: "assistant" as const, content: "父任务建议已准备，请确认" }];
  const continuation = { actions: [{ toolName: "workitem.create", status: "confirmed", projectId: state.project, result: { identity: { id: state.page, title: "父任务" }, resources: [{ kind: "workItem", id: state.page }] } }], truncated: false };
  await chatRag(actor, { question: "继续创建子任务", history }, undefined, undefined, { persistent: true, continuation });
  const messages = state.turn.mock.calls[0]![1] as { role: string; content: string }[];
  expect(messages).toEqual(expect.arrayContaining(history));
  const stored = messages.find(m => m.content?.startsWith('{"type":"assistant_conversation_state"'));
  expect(JSON.parse(stored!.content)).toMatchObject({ ...continuation, currentBusinessFacts: false });
});
it.each(["tools", "code"] as const)("%s规划到期直接进入无工具回答，不再发出纠正规划请求", async toolMode => {
  const controller = new AbortController();
  const timeout = AbortSignal.timeout.bind(AbortSignal);
  const clock = vi.spyOn(AbortSignal, "timeout").mockImplementation(ms => ms === 105000 ? controller.signal : timeout(ms));
  const toolsByTurn: unknown[][] = [];
  state.turn.mockReset().mockImplementation(async (_config, _messages, tools, hooks) => {
    toolsByTurn.push(tools);
    if (toolsByTurn.length === 1) {
      controller.abort(new DOMException("planning expired", "TimeoutError"));
      await hooks.usage?.({ inputTokens: null, outputTokens: null, cachedInputTokens: null, totalTokens: null, outcome: "failed" });
      throw controller.signal.reason;
    }
    return { content: "没有取得业务数据，无法统计。", calls: [], usage: 5 };
  });
  try {
    const reply = await chatRag(actor, { question: "统计任务数量" }, undefined, undefined, { toolMode });
    expect(reply.ok).toBe(true);
    expect(reply.answer).toBe("没有取得业务数据，无法统计。");
    expect(toolsByTurn).toHaveLength(2);
    expect(toolsByTurn[0]!.length).toBeGreaterThan(0);
    expect(toolsByTurn[1]).toEqual([]);
    expect(reply.usage!.attempts).toHaveLength(2);
    expect(reply.usage!.complete).toBe(false);
  } finally { clock.mockRestore(); }
});
it("模型生成失败仍保存失败尝试的已知计量，并标明累计统计不完整", async () => {
  state.turn.mockReset().mockImplementation(async (_config, _messages, _tools, hooks) => {
    await hooks.usage?.({ inputTokens: 7, outputTokens: 3, cachedInputTokens: 2, totalTokens: 10, outcome: "failed" });
    throw Error("provider unavailable");
  });
  const reply = await chatRag(actor, { question: "q" });
  expect(reply.ok).toBe(false);
  expect(reply.usage).toMatchObject({ inputTokens: 7, outputTokens: 3, cachedInputTokens: 2, totalTokens: 10, available: true, complete: false });
  expect(state.usage).toHaveBeenCalledWith("call", expect.objectContaining({ totalTokens: 10, status: "FAILED" }));
});
it.each([false, true])("工具模式已有完整答复只交付一次，仍须最终权限检查（撤权=%s）", async revoked => {
  const events: unknown[] = [];
  let turns = 0;
  state.turn.mockReset().mockImplementation(async () => {
    if (++turns === 1) return { content: "", calls: [{ id: "read", name: "knowledge_search", arguments: JSON.stringify({ projectId: state.project, q: "q" }) }], usage: 10 };
    if (turns === 2) return { content: "已核验的知识正文。", calls: [], usage: 20 };
    throw Error("已经完成的正文不能再次生成");
  });
  if (revoked) state.deliveryCheck.mockRejectedValue(Object.assign(Error("revoked"), { code: "FORBIDDEN" }));
  const attempt = chatRag(actor, { question: "q" }, undefined, undefined, { toolMode: "tools", emit: async event => { events.push(event); } });
  if (revoked) await expect(attempt).rejects.toHaveProperty("code", "FORBIDDEN");
  else expect(await attempt).toMatchObject({ ok: true, answer: "已核验的知识正文。" });
  expect(turns).toBe(2);
  expect(events.filter(event => (event as { type: string }).type === "delta")).toEqual(revoked ? [] : [{ type: "delta", text: "已核验的知识正文。" }]);
});
beforeEach(() => {
  state.rawRead = undefined;
  state.deliveryCheck.mockReset().mockResolvedValue(undefined);
  state.deliveryBound.mockReset().mockReturnValue(1);
  state.codeExecute.mockReset();
  state.codeSearch.mockReset().mockImplementation(async (_access: unknown, input: { names?: string[] }) => ({ candidates: [], contracts: input.names?.map(name => ({ name })) ?? [] }));
  state.extra = [];
  state.propose.mockReset();
  state.turn.mockReset();
  state.usage.mockReset();
  state.turn
    .mockResolvedValueOnce({
      content: "",
      calls: [
        {
          id: "1",
          name: "knowledge_search",
          arguments: JSON.stringify({ projectId: state.project, q: "q" }),
        },
      ],
      usage: 10,
    })
    .mockResolvedValueOnce({ content: "", calls: [], usage: 20 })
    .mockResolvedValueOnce({ content: "answer", calls: [], usage: 30 });
});
it("Code正文只在整份结果完成最终权限复核后交付，撤权时没有先泄漏的片段", async () => {
  const events: unknown[] = [];
  const usage: unknown[] = [];
  let turns = 0;
  state.turn.mockReset().mockImplementation(async (_config, _messages, _tools, hooks) => {
    if (++turns === 1) return { content: "", calls: [], usage: 1 };
    await hooks.delta("机密结果");
    state.deliveryCheck.mockRejectedValue(Object.assign(Error("revoked"), { code: "FORBIDDEN" }));
    return { content: "机密结果", calls: [], usage: 1 };
  });
  await expect(chatRag(actor, { question: "q" }, undefined, undefined, { toolMode: "code", usage: async attempt => { usage.push(attempt); }, emit: async event => { events.push(event); } })).rejects.toMatchObject({ code: "FORBIDDEN" });
  expect(events.filter(event => (event as { type: string }).type === "delta")).toEqual([]);
  expect(usage).toHaveLength(2);
  expect(usage).toEqual(expect.arrayContaining([expect.objectContaining({ totalTokens: 1 })]));
});
it("Code计算读取保留领域输出契约字段，普通助手继续使用文本投影", async () => {
  state.extra = [{ name: "project.get", kind: "read", description: "project", inputSchema: {} }];
  state.rawRead = { id: state.project, name: "Project", description: "用于代码筛选的真实字段", version: 3 };
  let received: unknown;
  state.codeExecute.mockImplementation(async (access, input) => {
    received = await access.read("project.get", { projectId: state.project });
    return { version: 1, result: received, facts: [], plan: null, execution: { executionId: "exec", requestId: input.requestId, status: "completed", calls: 1, incomplete: false } };
  });
  state.turn.mockReset().mockResolvedValueOnce({ content: "", calls: [{ id: "schema", name: "code_search", arguments: JSON.stringify({ names: ["project.get"] }) }, { id: "script", name: "code_execute", arguments: JSON.stringify({ code: "return {};" }) }], usage: 1 }).mockResolvedValue({ content: "answer", calls: [], usage: 1 });
  const reply = await chatRag(actor, { question: "q" }, undefined, undefined, { toolMode: "code" });
  expect(reply.ok).toBe(true);
  expect(received).toEqual(state.rawRead);
});
it("Code首轮按原问题取得精确契约，模型可直接读取且不必重写搜索词", async () => {
  state.extra = [{ name: "testCase.get", kind: "read", description: "case", inputSchema: {} }];
  state.rawRead = { id: "case", title: "覆盖结果", projectId: state.project };
  state.codeSearch.mockResolvedValueOnce({ candidates: [], contracts: [{ name: "testCase.get", inputSchema: { type: "object" }, outputSchema: { type: "object", properties: { id: { type: "string" } } }, version: "v1" }] });
  state.codeExecute.mockImplementation(async access => ({ version: 1, result: await access.read("testCase.get", { projectId: state.project, caseId: "case" }), facts: [], plan: null, execution: { executionId: "exec", requestId: "request", status: "completed", calls: 1, incomplete: false } }));
  let first = true;
  state.turn.mockReset().mockImplementation(async (_config, messages) => {
    if (first) {
      first = false;
      const context = messages.map((message: { content?: string }) => { try { return JSON.parse(message.content ?? ""); } catch { return null; } }).find((value: { type?: string } | null) => value?.type === "assistant_code_discovery");
      expect(context).toMatchObject({ contracts: [{ name: "testCase.get", inputSchema: { type: "object" }, outputSchema: { properties: { id: { type: "string" } } } }] });
      return { content: "", calls: [{ id: "read", name: "code_execute", arguments: JSON.stringify({ code: "return {};" }) }], usage: 1 };
    }
    return { content: "已核验用例", calls: [], usage: 1 };
  });
  const reply = await chatRag(actor, { question: "读取用例及需求引用" }, undefined, undefined, { toolMode: "code" });
  expect(reply).toMatchObject({ ok: true, answer: "已核验用例", evidence: [{ toolName: "testCase.get" }] });
});
it.each([false, true])("Code模型状态引用已交付的宿主事实，保留交付后新增的失败事实（新增=%s）", async lateFailure => {
  state.codeExecute.mockImplementation(async (_access, input, context) => {
    context.record("workitem.list", { projectId: state.project }, { items: [{ id: "work" }], total: 2 });
    const facts = structuredClone(context.facts);
    if (lateFailure) context.record("workitem.get", { workItemId: "removed" }, null, new CodeModeError("FORBIDDEN"));
    return { version: 1, result: { count: 1 }, facts, plan: null, execution: { executionId: "exec", requestId: input.requestId, status: "completed", calls: 1, incomplete: true } };
  });
  let turns = 0;
  let request: import("../src/server/services/assistant-provider.ts").ProviderMessage[] = [];
  state.turn.mockReset().mockImplementation(async (_config, messages) => {
    if (++turns === 1) return { content: "", calls: [{ id: "script", name: "code_execute", arguments: JSON.stringify({ code: "return {count:1};" }) }], usage: 1 };
    request = structuredClone(messages);
    return { content: "仅取得1项，分页不完整。", calls: [], usage: 1 };
  });
  const reply = await chatRag(actor, { question: "列出工作项" }, undefined, undefined, { toolMode: "code" });
  expect(reply).toMatchObject({ ok: true, answer: "仅取得1项，分页不完整。" });
  const executionState = JSON.parse(request.find(message => message.role === "system" && message.content?.startsWith('{"type":"assistant_execution_state"'))!.content!);
  const tool = JSON.parse(request.find(message => message.tool_call_id === "script")!.content!);
  expect(tool).toMatchObject({ result: { count: 1 }, facts: [{ toolName: "workitem.list", complete: false, pagination: { total: 2, returned: 1 } }], execution: { incomplete: true } });
  expect(executionState.code.factsRetainedInToolResult).toBe("script");
  expect(executionState.code.facts).toHaveLength(lateFailure ? 1 : 0);
  if (lateFailure) expect(executionState.code.facts[0]).toMatchObject({ toolName: "workitem.get", complete: false, error: { code: "FORBIDDEN" } });
  expect(executionState.code.incomplete).toBe(true);
});
it.each(["tools", "code"] as const)("%s明确回读成功回执由宿主执行现行详情能力，模型不调用工具仍有真实证据", async mode => {
  const first = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa", second = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";
  state.extra = [{ name: "workitem.get", kind: "read", description: "详情", inputSchema: { type: "object", properties: { workItemId: { type: "string" } }, required: ["workItemId"] } }];
  state.rawRead = { workItem: { id: first, projectId: state.project, parentId: second } };
  state.turn.mockReset().mockResolvedValue({ content: '{"created":2,"linked":true}', calls: [], usage: 1 });
  const reply = await chatRag(actor, { question: `对${first}和${second}逐一读取详情，最后一行输出JSON。` }, undefined, undefined, {
    toolMode: mode, continuation: { truncated: false, actions: [first, second].map(id => ({ toolName: "workitem.create", status: "succeeded", projectId: state.project, parameters: {}, result: { identity: { id }, resources: [{ kind: "workItem", id }] } })) },
  });
  expect(reply.ok).toBe(true);
  expect(reply.evidence?.map(e => e.verificationReads?.[0]?.parameters.workItemId)).toEqual([first, second]);
  const messages = state.turn.mock.calls[0]![1];
  const readback = messages.find((m: { content?: string }) => { try { return JSON.parse(m.content ?? "null")?.type === "assistant_receipt_readback"; } catch { return false; } });
  expect(JSON.parse(readback.content)).toMatchObject({ currentBusinessFacts: true, reads: [{ toolName: "workitem.get" }, { toolName: "workitem.get" }] });
});
it.each([false, true])("Code宿主发现漏读原问题引用时在原轮次内补齐，已有写计划不追加读取（plan=%s）", async planned => {
  const planId = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa", runId = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";
  state.extra = ["testPlan.report", "testRun.get"].map(name => ({ name, kind: "read", description: name, inputSchema: {} }));
  state.codeSearch.mockResolvedValue({ candidates: [], contracts: state.extra });
  state.rawRead = { failedCases: 1, linkedDefects: 1, passed: false, runId };
  let executions = 0, turns = 0;
  state.codeExecute.mockImplementation(async access => {
    if (++executions === 1) await access.read("testPlan.report", { projectId: state.project, planId });
    else await access.read("testRun.get", { projectId: state.project, runId });
    return { version: 1, result: { failedCases: 1, linkedDefects: 1, passed: false }, facts: [], plan: planned ? { planId: "prepared-plan" } : null,
      execution: { executionId: `exec-${executions}`, requestId: `request-${executions}`, status: "completed", calls: 1, incomplete: false } };
  });
  state.turn.mockReset().mockImplementation(async (_config, messages) => {
    const execution = JSON.parse(messages.find((m: { content?: string }) => m.content?.startsWith('{"type":"assistant_execution_state"')).content);
    turns++;
    if (turns === 2) expect(execution.code.requestReferences).toMatchObject({ usedIds: [planId], unusedIds: [runId] });
    if (turns === 3) {
      expect(planned).toBe(false);
      expect(messages.at(-1).content).toContain(runId);
    }
    if (turns === 4) expect(execution.code.requestReferences).toMatchObject({ usedIds: [planId, runId], unusedIds: [] });
    return turns === 1 || turns === 3
      ? { content: "", calls: [{ id: `read-${turns}`, name: "code_execute", arguments: JSON.stringify({ code: "return {};" }) }], usage: 1 }
      : { content: '{"failedCases":1,"linkedDefects":1,"passed":false}', calls: [], usage: 1 };
  });
  const reply = await chatRag(actor, { question: `读取测试计划${planId}的真实报告及执行${runId}`, projectIds: [state.project] }, undefined, undefined, { toolMode: "code", persistent: true });
  expect(reply.ok).toBe(true);
  expect(turns).toBe(planned ? 1 : 4);
  expect(reply.evidence?.map(row => row.toolName)).toEqual(planned ? ["testPlan.report"] : ["testPlan.report", "testRun.get"]);
});
it("tools执行详情参数被拒绝后纠正漏读，报告内出现执行ID不能代替成功详情读取", async () => {
  const planId = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa", runId = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";
  state.extra = ["testPlan.report", "testRun.get"].map(name => ({
    name, kind: "read", description: name,
    inputSchema: { type: "object", properties: { projectId: { type: "string" }, [name === "testPlan.report" ? "planId" : "runId"]: { type: "string" } }, required: ["projectId", name === "testPlan.report" ? "planId" : "runId"], additionalProperties: false },
  }));
  state.rawRead = { failedCases: 1, linkedDefects: 1, passed: false, runId };
  let turns = 0;
  state.turn.mockReset().mockImplementation(async (_config, _messages) => {
    if (++turns === 1) return { content: "", calls: [
      { id: "report", name: "testPlan_report", arguments: JSON.stringify({ projectId: state.project, planId }) },
      { id: "invalid-run", name: "testRun_get", arguments: JSON.stringify({ projectId: state.project, planId, runId }) },
    ], usage: 1 };
    if (turns === 3) return { content: "", calls: [{ id: "valid-run", name: "testRun_get", arguments: JSON.stringify({ projectId: state.project, runId }) }], usage: 1 };
    return { content: '{"failedCases":1,"linkedDefects":1,"passed":false}', calls: [], usage: 1 };
  });
  const reply = await chatRag(actor, { question: `读取测试计划${planId}的真实报告及执行${runId}`, projectIds: [state.project] }, undefined, undefined, { toolMode: "tools" });
  expect(reply).toMatchObject({ ok: true, answer: '{"failedCases":1,"linkedDefects":1,"passed":false}' });
  expect(reply.evidence?.map(row => row.toolName)).toEqual(["testPlan.report", "testRun.get"]);
  expect(reply.evidence?.at(-1)?.verificationReads).toEqual([{ toolName: "testRun.get", parameters: { projectId: state.project, runId } }]);
  expect(reply.usage?.attempts).toHaveLength(4);
});
it("宿主契约预取限流时说明发现失败，不调用模型或伪装成模型服务失败", async () => {
  state.codeSearch.mockRejectedValueOnce(new CodeModeError("RATE_LIMITED"));
  const reply = await chatRag(actor, { question: "读取用例" }, undefined, undefined, { toolMode: "code" });
  expect(reply).toMatchObject({ ok: false, answer: null, note: "能力发现暂不可用（RATE_LIMITED），本轮尚未调用模型，请稍后重试。" });
  expect(state.turn).not.toHaveBeenCalled();
});
it("全部脚本失败时不展示模型虚构的成功答案，保留失败关联和计量", async () => {
  state.codeExecute.mockResolvedValue({ version: 1, result: null, facts: [], plan: null, execution: { executionId: "failed", requestId: "request", status: "failed", calls: 0, incomplete: true } });
  state.turn.mockReset().mockResolvedValueOnce({ content: "", calls: [{ id: "script", name: "code_execute", arguments: JSON.stringify({ code: "async function main(){}" }) }], usage: 7 }).mockResolvedValue({ content: '创建成功：{"created":2,"linked":true}', calls: [], usage: 3 });
  const events: unknown[] = [];
  const result = await chatRag(actor, { question: "创建父子任务" }, undefined, undefined, { toolMode: "code", emit: async event => { events.push(event); } });
  expect(result).toMatchObject({ ok: false, answer: null, citations: [], usage: { totalTokens: expect.any(Number) }, codeExecutions: [{ executionId: "failed", plan: null }] });
  expect(JSON.stringify(events)).not.toContain("创建成功");
});
it("只计算显式输入且成功返回JSON时仍可回答，无需伪造业务读取事实", async () => {
  state.codeExecute.mockResolvedValue({ version: 1, result: { sum: 3 }, facts: [], plan: null, execution: { executionId: "calculation", requestId: "request", status: "completed", calls: 0, incomplete: false } });
  state.turn.mockReset().mockResolvedValueOnce({ content: "", calls: [{ id: "script", name: "code_execute", arguments: JSON.stringify({ code: "return {sum:input.a+input.b};", input: { a: 1, b: 2 } }) }], usage: 1 }).mockResolvedValue({ content: "计算结果为3", calls: [], usage: 1 });
  const result = await chatRag(actor, { question: "计算1+2" }, undefined, undefined, { toolMode: "code" });
  expect(result).toMatchObject({ ok: true, answer: "计算结果为3" });
});
it("缺少所需文档来源仍保留Code待确认计划，并清除编造原文", async () => {
  state.codeExecute.mockResolvedValue({ version: 1, result: { prepared: true }, facts: [], plan: { planId: "prepared-plan" }, execution: { executionId: "planned", requestId: "request", status: "completed", calls: 1, incomplete: false } });
  state.turn.mockReset().mockResolvedValueOnce({ content: "", calls: [{ id: "script", name: "code_execute", arguments: JSON.stringify({ code: "return {prepared:true};" }) }], usage: 1 }).mockResolvedValue({ content: "根据《虚构文档》原文已准备计划。", calls: [], usage: 1 });
  const reply = await chatRag(actor, { question: "根据项目文档准备修改计划并引用原文。" }, undefined, undefined, { toolMode: "code", persistent: true });
  expect(reply).toMatchObject({ ok: true, codeExecutions: [{ executionId: "planned", plan: { planId: "prepared-plan" } }] });
  expect(reply.answer).not.toContain("虚构文档");
  expect(reply.answer).toMatch(/无法.*引用/u);
});
it.each(["tools", "code"] as const)("%s模式的基础质量读取保留领域复核参数，不能仅复核项目可见性", async toolMode => {
  state.extra = [{ name: "testCase.get", kind: "read", description: "case", inputSchema: {} }];
  state.rawRead = { id: "case", title: "覆盖结果", projectId: state.project };
  const parameters = { projectId: state.project, caseId: "case" };
  state.codeExecute.mockImplementation(async access => ({ version: 1, result: await access.read("testCase.get", parameters), facts: [], plan: null, execution: { executionId: "exec", requestId: "request", status: "completed", calls: 1, incomplete: false } }));
  state.turn.mockReset().mockResolvedValueOnce({ content: "", calls: [...(toolMode === "code" ? [{ id: "schema", name: "code_search", arguments: JSON.stringify({ names: ["testCase.get"] }) }] : []), { id: "read", name: toolMode === "code" ? "code_execute" : "testCase_get", arguments: JSON.stringify(toolMode === "code" ? { code: "return {};" } : parameters) }], usage: 1 }).mockResolvedValue({ content: "answer", calls: [], usage: 1 });
  const reply = await chatRag(actor, { question: "q" }, undefined, undefined, { toolMode });
  expect(reply.ok).toBe(true);
  expect(reply.evidence?.[0]?.verificationReads).toEqual([{ toolName: "testCase.get", parameters }]);
});
it("Code Mode真实会话只装载两个入口，共用证据投影并保存宿主执行关联", async () => {
  state.codeExecute.mockImplementation(async (access, input) => ({ version: 1, result: await access.read("knowledge.search", { projectId: state.project, q: "q" }), facts: [], plan: null, execution: { executionId: "exec", requestId: input.requestId, status: "completed", calls: 1, incomplete: false } }));
  let turns=0;
  state.turn.mockReset().mockImplementation(async (_config,_messages,tools) => {
    if(++turns===1){expect(tools.map((t:{function:{name:string}})=>t.function.name)).toEqual(["code_search","code_execute"]);return {content:"",calls:[{id:"schema",name:"code_search",arguments:JSON.stringify({names:["knowledge.search"]})},{id:"script",name:"code_execute",arguments:JSON.stringify({code:'return await api.call("knowledge.search", {});'})}],usage:1};}
    return { content:"answer", calls:[],usage:1 };
  });
  const reply=await chatRag(actor,{question:"q"},undefined,undefined,{persistent:true,toolMode:"code",conversationId:"conversation",messageRequestId:"message"});
  expect(reply.evidence?.[0]?.toolName).toBe("knowledge.search");
  expect(reply.citations[0]?.pageId).toBe(state.page);
  expect(reply.actions).toEqual([]);
  expect(reply.codeExecutions).toEqual([{ requestId: expect.stringMatching(/^[a-f0-9]{64}$/), executionId:"exec", plan:null }]);
});
it.each(["vector", "keyword"])(
  "保留真实%s检索mode并为成功turn逐次计量",
  async (mode) => {
    state.mode = mode;
    const reply = await chatRag(actor, {
      question: "q",
    });
    expect(reply.mode).toBe(mode);
    expect(reply.citations[0]?.projectId).toBe(state.project);
    expect(state.usage).toHaveBeenCalledTimes(3);
    expect(state.usage.mock.calls.map((c) => c[1])).toEqual([
      expect.objectContaining({ totalTokens: 10, status: "SUCCEEDED" }),
      expect.objectContaining({ totalTokens: 20, status: "SUCCEEDED" }),
      expect.objectContaining({ totalTokens: 30, status: "SUCCEEDED" }),
    ]);
  },
);
it("真实知识命中精确投影Citation字段，不能带chunk/score/mode破坏MCP输出schema", async () => {
  state.mode = "keyword";
  const reply = await chatRag(actor, {
    question: "q",
  });
  expect(Object.keys(reply.citations[0]!).sort()).toEqual(
    [
      "pageId",
      "projectId",
      "projectName",
      "title",
      "headingPath",
      "snippet",
    ].sort(),
  );
  const { AjvJsonSchemaValidator } =
    await import("@modelcontextprotocol/sdk/validation/ajv");
  const { outputSchemaFor } = await import("../src/server/mcp/contracts.ts");
  expect(
    new AjvJsonSchemaValidator().getValidator(
      outputSchemaFor({ name: "rag.chat" } as never),
    )({ result: reply }).valid,
  ).toBe(true);
});

it("内部propose调用登记真实操作卡并以原域名报告status，最终状态仅认可真实action", async () => {
  state.extra = [
    {
      name: "workitem.update",
      kind: "write",
      description: "update",
      inputSchema: {},
    },
  ];
  const proposal = { id: "a", toolName: "workitem.update", status: "pending" };
  state.propose.mockResolvedValue(proposal);
  state.turn.mockReset();
  const executionStates: {
    confirmation: { available: boolean; actionIds: string[] };
  }[] = [];
  state.turn.mockImplementation(async (_config, messages, tools) => {
    const stateMessage = messages.find(
      (m: { role: string; content?: string }) =>
        m.role === "system" &&
        m.content?.startsWith('{"type":"assistant_execution_state"'),
    );
    executionStates.push(JSON.parse(stateMessage.content));
    if (executionStates.length === 1) {
      expect(
        tools.some(
          (t: { function: { name: string } }) =>
            t.function.name === "propose_workitem_update",
        ),
      ).toBe(true);
      return {
        content: "",
        calls: [
          {
            id: "w",
            name: "propose_workitem_update",
            arguments: JSON.stringify({ workItemId: "w", title: "updated" }),
          },
        ],
        usage: 1,
      };
    }
    return { content: "建议已登记", calls: [], usage: 1 };
  });
  const emit = vi.fn(async () => {});
  const reply = await chatRag(
    actor,
    { question: "先生成修改建议，确认再执行，最后一行输出JSON。" },
    undefined,
    undefined,
    { persistent: true, emit },
  );
  expect(state.propose).toHaveBeenCalledTimes(1);
  expect(state.turn).toHaveBeenCalledTimes(1);
  expect(state.propose.mock.calls[0]?.[1].name).toBe("workitem.update");
  expect(reply.actions).toEqual([proposal]);
  expect(executionStates[0]?.confirmation.available).toBe(false);
  expect(executionStates).toHaveLength(1);
  expect(reply.answer).toContain("请核对操作卡并确认");
  expect(emit).toHaveBeenCalledWith({
    type: "status",
    phase: "tool",
    toolName: "workitem.update",
  });
});
it("最终轮保留未核验计划和无操作卡的服务端事实", async () => {
  state.turn.mockReset();
  state.turn.mockImplementation(async (_config, messages) => {
    const stateMessage = messages.find(
      (m: { role: string; content?: string }) =>
        m.role === "system" &&
        m.content?.startsWith('{"type":"assistant_execution_state"'),
    );
    const execution = JSON.parse(stateMessage.content);
    expect(execution.confirmation).toEqual({ available: false, actionIds: [] });
    expect(execution.plans[0].milestones.state).toBe("unverified");
    expect(execution.plans[0].canClaimNoSupportedPlans).toBe(false);
    return { content: "尚未核验", calls: [], usage: 1 };
  });
  const reply = await chatRag(actor, {
    question: "是否有计划基准",
  });
  expect(reply.actions).toEqual([]);
  expect(reply.answer).toBe("尚未核验");
  expect(state.turn).toHaveBeenCalledTimes(1);
});

it("模型规划提示允许已开放的子记录删除，同时保留主体和外部发送边界", async () => {
  await chatRag(actor,{question:"记录并复核工时"});
  const messages=state.turn.mock.calls[0]![1] as {role:string;content:string}[];
  const system=messages.find(row=>row.role === "system")!.content;
  expect(system).toContain("工时/进展子记录删除");
  expect(system).toContain("工作项/文档主体删除");
  expect(system).toContain("发送邮件/IM");
  expect(system).toContain("外部同步通过后台队列");
});

it("模型只声称生成卡但没有调用工具时，允许一次纠正并返回真实登记建议", async () => {
  state.extra = [{ name: "workitem.update", kind: "write", description: "update", inputSchema: {} }];
  const proposal = { id: "a", toolName: "workitem.update", status: "pending" };
  state.propose.mockResolvedValue(proposal);
  state.turn.mockReset();
  let turns = 0;
  state.turn.mockImplementation(async (_config, _messages, tools) => {
    turns++;
    if (turns === 1) return { content: "已为你生成一条待确认建议，请点击确认。", calls: [], usage: 1 };
    if (turns === 2 && tools.length) return { content: "", calls: [{ id: "w", name: "propose_workitem_update", arguments: '{"workItemId":"w","title":"updated"}' }], usage: 1 };
    return { content: "建议已登记，请核对后确认。", calls: [], usage: 1 };
  });
  const reply = await chatRag(actor, { question: "生成修改建议，确认后再执行" }, undefined, undefined, { persistent: true });
  expect(reply.actions).toEqual([proposal]);
  expect(reply.answer).toContain("请核对操作卡并确认");
});

it("纠正后仍虚构确认卡时，重置流并标记交付失败，重试次数有界", async () => {
  state.extra = [{ name: "workitem.update", kind: "write", description: "update", inputSchema: {} }];
  state.turn.mockReset().mockResolvedValue({ content: "已为你生成一条待确认建议，请点击确认。", calls: [], usage: 1 });
  const emit = vi.fn(async () => {});
  const reply = await chatRag(actor, { question: "生成修改建议" }, undefined, undefined, { persistent: true, emit });
  expect(reply.actions).toEqual([]);
  expect(reply.ok).toBe(false);
  expect(reply.answer).toBeNull();
  expect(reply.note).toContain("未生成可确认的操作建议");
  expect(emit).toHaveBeenCalledWith({ type: "reset" });
  expect(state.turn).toHaveBeenCalledTimes(2);
});

it.each(["确认卡已创建，请核对后确认。", "待确认建议已创建，确认后即可生效。", "未执行变更。确认卡已创建。"])("无卡时拦截目标在前的虚构说法：%s", async content => {
  state.turn.mockReset().mockResolvedValue({ content, calls: [], usage: 1 });
  const reply = await chatRag(actor, { question: "本轮有待确认操作吗" }, undefined, undefined, { persistent: true });
  expect(reply.actions).toEqual([]);
  expect(reply.ok).toBe(false);
  expect(reply.note).toContain("未生成可确认的操作建议");
});

it.each(["这轮有没有确认卡？", "如何生成修改建议？", "不要生成修改建议，只说明现状。"])("否定和说明查询不会触发建议登记纠正：%s", async question => {
  const content = "当前没有已生成的确认卡，请不要点击确认。";
  state.extra = [{ name: "workitem.update", kind: "write", description: "update", inputSchema: {} }];
  state.turn.mockReset().mockResolvedValue({ content, calls: [], usage: 1 });
  const reply = await chatRag(actor, { question }, undefined, undefined, { persistent: true });
  expect(reply.answer).toBe(content);
  expect(reply.actions).toEqual([]);
  expect(state.turn).toHaveBeenCalledTimes(1);
});

it.each(["请说明生成修改建议的流程。", "解释一下创建确认卡的方法。", "你能生成修改建议吗？"])("说明和能力询问即使模型虚构卡也不会额外要求登记：%s", async question => {
  state.extra = [{ name: "workitem.update", kind: "write", description: "update", inputSchema: {} }];
  state.turn.mockReset().mockResolvedValue({ content: "确认卡已创建，请核对后确认。", calls: [], usage: 1 });
  const reply = await chatRag(actor, { question }, undefined, undefined, { persistent: true });
  expect(reply.actions).toEqual([]);
  expect(reply.ok).toBe(false);
  expect(reply.note).toContain("未生成可确认的操作建议");
  expect(state.turn).toHaveBeenCalledTimes(1);
});

it.each([false, true])("Code工具耗尽可执行额度仍保留交付复核，撤权照常拒绝（撤权=%s）", async revoked => {
  state.extra = [{ name: "workitem.get", kind: "read", description: "详情", inputSchema: {} }];
  state.rawRead = { workItem: { id: state.page, projectId: state.project } };
  state.codeSearch.mockResolvedValue({ candidates: [], contracts: [{ name: "workitem.get" }] });
  let used = 0, scriptCount = 0;
  state.codeExecute.mockImplementation(async (access, _input, context) => withCodeContext(context, async () => {
    scriptCount++;
    await readCapabilitySnapshot("workitem.get", {}, async () => ({}));
    await access.read("workitem.get", { workItemId: state.page });
    const remaining = context.budget.remaining;
    if (remaining) context.budget.reserve(remaining);
    used = context.budget.used;
    return { version: 1, result: { verified: true }, facts: [], plan: null, execution: { executionId: "exec", requestId: "request", status: "completed", calls: used, incomplete: false } };
  }));
  const toolsByTurn: number[] = [];
  state.turn.mockReset().mockImplementation(async (_config, _messages, tools) => {
    toolsByTurn.push(tools.length);
    return toolsByTurn.length === 1 ? { content: "", calls: [{ id: "script", name: "code_execute", arguments: '{"code":"return {};"}' }], usage: 1 }
      : { content: "已读取真实详情。", calls: [], usage: 1 };
  });
  state.deliveryCheck.mockImplementation(async () => {
    await readCapabilitySnapshot("workitem.get", {}, async () => ({}));
    used = currentCodeContext()!.budget.used;
    if (revoked) throw Object.assign(Error("revoked"), { code: "FORBIDDEN" });
  });
  const events: unknown[] = [];
  const attempt = chatRag(actor, { question: "读取详情" }, undefined, undefined, { toolMode: "code", emit: async event => { events.push(event); } });
  if (revoked) await expect(attempt).rejects.toMatchObject({ code: "FORBIDDEN" });
  else expect(await attempt).toMatchObject({ ok: true, answer: "已读取真实详情。" });
  expect(scriptCount).toBe(1);
  expect(toolsByTurn).toEqual([2, 0]);
  expect(used).toBe(32);
  expect(events.filter(event => (event as { type: string }).type === "delta")).toEqual(revoked ? [] : [{ type: "delta", text: "已读取真实详情。" }]);
});

it("新证据无法预留交付额度时不交付该结果，已有证据仍可完成最终复核", async () => {
  state.extra = [{ name: "workitem.get", kind: "read", description: "详情", inputSchema: {} }];
  state.rawRead = { workItem: { id: state.page, projectId: state.project } };
  state.codeSearch.mockResolvedValue({ candidates: [], contracts: [{ name: "workitem.get" }] });
  state.deliveryBound.mockImplementation(reply => reply.evidence.length === 1 ? 1 : 32);
  state.codeExecute.mockImplementation(async (access, _input, context) => withCodeContext(context, async () => {
    await readCapabilitySnapshot("workitem.get", {}, async () => ({}));
    await access.read("workitem.get", { workItemId: state.page });
    await expect(access.read("workitem.get", { workItemId: state.page })).rejects.toHaveProperty("code", "CALL_BUDGET_EXCEEDED");
    return { version: 1, result: { verified: 1 }, facts: [], plan: null, execution: { executionId: "exec", requestId: "request", status: "completed", calls: 1, incomplete: true } };
  }));
  state.deliveryCheck.mockImplementation(async () => { await readCapabilitySnapshot("workitem.get", {}, async () => ({})); });
  state.turn.mockReset().mockResolvedValueOnce({ content: "", calls: [{ id: "script", name: "code_execute", arguments: '{"code":"return {};"}' }], usage: 1 })
    .mockResolvedValue({ content: "只取得一项可交付事实。", calls: [], usage: 1 });
  const reply = await chatRag(actor, { question: "读取详情" }, undefined, undefined, { toolMode: "code" });
  expect(reply.ok).toBe(true);
  expect(reply.evidence).toHaveLength(1);
});

it.each(["tools", "code"] as const)("%s明确续接未完成操作时允许原轮次内一次补齐检查，不以成功回执当整项完成", async toolMode => {
  let turns = 0;
  state.turn.mockReset().mockImplementation(async () => ({ content: ++turns === 1 ? "已回读已确认的对象。" : "当前只核验了前序对象，剩余操作尚未完成。", calls: [], usage: 1 }));
  const reply = await chatRag(actor, { question: "继续上轮已确认操作，禁止重复写入已存在对象，仅补齐原请求缺少的步骤。" }, undefined, undefined, {
    persistent: true, toolMode, continuation: { truncated: false, actions: [{ toolName: "fixture.create", status: "confirmed", projectId: state.project, parameters: {} }] },
  });
  expect(turns).toBe(2);
  expect(reply.answer).toContain("尚未完成");
});
it.each(["tools", "code"] as const)("%s未完成续接从首轮区分建议登记与用户确认，不等过早回答后才提示", async toolMode => {
  const seen: unknown[] = [];
  state.turn.mockReset().mockImplementation(async (_config, messages) => {
    const stateMessage = messages.find((message: { content?: string }) => message.content?.startsWith('{"type":"assistant_execution_state"'));
    seen.push(JSON.parse(stateMessage.content).continuation);
    return { content: "剩余工作无法完成，尚未登记建议。", calls: [], usage: 1 };
  });
  await chatRag(actor, { question: "继续补齐原请求缺少的步骤。" }, undefined, undefined, { persistent: true, toolMode,
    continuation: { truncated: false, actions: [{ toolName: "fixture.create", status: "confirmed", projectId: state.project, parameters: {} }] } });
  expect(seen[0]).toMatchObject({ intent: "resume_unfinished", preparationNeedsConfirmation: false, executionNeedsConfirmation: true });
});
it("本轮不存在操作卡时持续声称已生成卡片不能被保存成成功业务回答", async () => {
  state.turn.mockReset().mockResolvedValue({ content: '已生成操作建议，请点击确认。\n{"count":null}', calls: [], usage: 1 });
  const reply = await chatRag(actor, { question: "生成剩余操作建议，最后一行输出JSON。" }, undefined, undefined, { persistent: true, toolMode: "tools" });
  expect(reply.ok).toBe(false);
  expect(reply.answer).toBeNull();
  expect(reply.usage?.attempts.length).toBeGreaterThan(1);
});
it.each(["继续核验，上轮操作已完成，本轮只读，不再生成任何写建议。", "解释上轮操作为什么失败", "不要继续补齐原请求"]) ("只读、说明及取消续接不追加写规划：%s", async question => {
  let turns = 0;
  state.turn.mockReset().mockImplementation(async () => { turns++; return { content: "依据当前请求核验。", calls: [], usage: 1 }; });
  await chatRag(actor, { question }, undefined, undefined, { persistent: true, toolMode: "tools", continuation: { truncated: false, actions: [{ toolName: "fixture.create", status: "confirmed", projectId: state.project, parameters: {} }] } });
  expect(turns).toBe(1);
});

it("tools流式答复规范化后重置旧排版，最终只交付原业务值", async () => {
  const events: { type: string; text?: string }[] = [];
  state.turn.mockReset().mockImplementation(async (_config, _messages, _tools, hooks) => {
    const content = '```json\n{"count":null,"linked":false}\n```';
    await hooks.delta(content);
    return { content, calls: [], usage: 1 };
  });
  const reply = await chatRag(actor, { question: "最后一行输出JSON。" }, undefined, undefined, { toolMode: "tools", emit: async event => { events.push(event); } });
  expect(reply.answer).toBe('{"count":null,"linked":false}');
  expect(events.slice(-2)).toEqual([{ type: "reset" }, { type: "delta", text: '{"count":null,"linked":false}' }]);
});

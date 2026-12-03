// @vitest-environment node
import { expect, it, vi } from "vitest";
import { AssistantCodeTools } from "../src/server/services/assistant-code-mode.ts";
import type { CodeAccess } from "../src/server/application/code-mode/types.ts";
import { codeMode } from "../src/server/application/code-mode/service.ts";
import { CodeModeError } from "../src/server/application/code-mode/limits.ts";
import { safeCodeError } from "../src/server/application/code-mode/context.ts";
import { readCapabilitySnapshot } from "../src/server/application/tool-gateway.ts";
import { withCodeContext } from "../src/server/application/code-mode/context.ts";
import { searchCodeTools } from "../src/server/application/code-mode/catalogue.ts";
import { AjvJsonSchemaValidator } from "@modelcontextprotocol/sdk/validation/ajv";
vi.mock("../src/server/application/code-mode/service.ts", () => ({ codeMode: { search: vi.fn(async () => ({ candidates: [] })), readRequest: vi.fn(), execute: vi.fn(async () => ({ version: 1, result: true, facts: [], execution: { executionId: "exec", requestId: "host-id", status: "completed", calls: 0, incomplete: false }, plan: null })) } }));
it("后续脚本不会重新交付先前执行的事实，恢复读取与全部执行继续使用同一预算", async () => {
  const tools = new AssistantCodeTools({ check: async () => {} } as CodeAccess, { persistent: true, namespace: "execution-scope" });
  for (const name of ["earlier", "current"]) {
    vi.mocked(codeMode.execute).mockImplementationOnce(async (_access, input, context) => {
      expect(context!.facts).toHaveLength(0);
      await withCodeContext(context!, () => readCapabilitySnapshot(name, {}, async () => ({ ok: true })));
      return { version: 1, result: true, facts: [...context!.facts], execution: { executionId: name, requestId: input.requestId, status: "completed", calls: context!.budget.used, incomplete: false }, plan: null };
    });
    const reply = await tools.invoke("code_execute", { code: "return true;" });
    expect(reply).toHaveProperty("facts", [expect.objectContaining({ toolName: name })]);
  }
  expect(tools.context.facts.map(fact => fact.toolName)).toEqual(["earlier", "current"]);
  expect(tools.context.budget.used).toBe(2);
});
it("发现参数超限返回可恢复的搜索错误，不能把模型参数错误伪装成服务故障", async () => {
  const tools = new AssistantCodeTools({} as CodeAccess, { persistent: true, namespace: "invalid-search" });
  await expect(tools.invoke("code_search", { names: ["a", "b", "c", "d"] })).rejects.toMatchObject({ code: "VALIDATION", phase: "search" });
  const message = safeCodeError(new CodeModeError("VALIDATION", "private", "search"));
  expect(message.message).toMatch(/query/u);
  expect(message.message).toMatch(/names/u);
  expect(message.message).not.toContain("private");
});
it("模型只有搜索和执行入口，确认不能由模型调用", () => {
  const tools = new AssistantCodeTools({} as CodeAccess, { persistent: true, namespace: "message" });
  expect(tools.definitions().map(tool => tool.function.name)).toEqual(["code_search", "code_execute"]);
  expect(JSON.stringify(tools.definitions())).not.toContain("userConfirmed");
});
it("模型发现契约只接受业务查询和精确名称，响应额度由宿主默认值控制", () => {
  const tools = new AssistantCodeTools({} as CodeAccess, { persistent: true, namespace: "host-search-budget" });
  const schema = tools.definitions()[0]!.function.parameters;
  const validate = new AjvJsonSchemaValidator().getValidator(schema);
  expect(validate({ query: "测试失败" }).valid).toBe(true);
  expect(validate({ names: ["testRun.get"] }).valid).toBe(true);
  expect(validate({ query: "测试失败", responseBytes: 1024 }).valid).toBe(false);
  expect(validate({ query: "测试失败", limit: 1 }).valid).toBe(false);
});
it("临时只读执行的能力发现也只暴露读取契约，精确查询写能力拒绝", async () => {
  const definitions = [
    { name: "workitem.list", kind: "read" as const, description: "读取工作项", inputSchema: { type: "object" }, outputSchema: { type: "object" }, handler: async () => ({}) },
    { name: "workitem.create", kind: "write" as const, description: "创建工作项", inputSchema: { type: "object" }, outputSchema: { type: "object" }, handler: async () => ({}) },
  ];
  const tools = new AssistantCodeTools({ tools: definitions, canDiscover: async () => true } as unknown as CodeAccess, { persistent: false, namespace: "readonly-discovery" });
  vi.mocked(codeMode.search).mockImplementationOnce(searchCodeTools);
  const reply = await tools.invoke("code_search", { query: "创建后读取工作项" }) as Awaited<ReturnType<typeof searchCodeTools>>;
  expect(reply.candidates.map(tool => tool.name)).toEqual(["workitem.list"]);
  expect(reply.contracts.map(tool => tool.name)).toEqual(["workitem.list"]);
  vi.mocked(codeMode.search).mockImplementationOnce(searchCodeTools);
  await expect(tools.invoke("code_search", { names: ["workitem.create"] })).rejects.toHaveProperty("code", "FORBIDDEN");
});
it("助手遗漏搜索词时使用本轮用户问题，显式query或names仍优先", async () => {
  const tools = new AssistantCodeTools({} as CodeAccess, { persistent: false, namespace: "request-default", requestQuery: "读取需求当前影响和用例版本引用" });
  await tools.invoke("code_search", { limit: 5 });
  expect(codeMode.search).toHaveBeenLastCalledWith(expect.anything(), { query: "读取需求当前影响和用例版本引用", limit: 5 });
  await tools.invoke("code_search", { query: "测试失败" });
  expect(codeMode.search).toHaveBeenLastCalledWith(expect.anything(), { query: "测试失败" });
  await tools.invoke("code_search", { names: ["testCase.get"] });
  expect(codeMode.search).toHaveBeenLastCalledWith(expect.anything(), { names: ["testCase.get"] });
});
it("模型不能伪造执行请求ID，宿主生成稳定消息关联", async () => {
  const tools = new AssistantCodeTools({ check: async () => {} } as CodeAccess, { persistent: true, namespace: "message" });
  await expect(tools.invoke("code_commit", {})).rejects.toHaveProperty("code", "FORBIDDEN");
  await expect(tools.invoke("code_execute", { code: "return true;", requestId: "forged" })).rejects.toThrow();
  const reply = await tools.invoke("code_execute", { code: "return true;" });
  expect(reply).toHaveProperty("result", true);
  expect(tools.executions).toHaveLength(1);
});
it("脚本类型错误向模型返回已授权的失败事实和消耗，不能丢失已成功读取", async () => {
  const tools = new AssistantCodeTools({ check: async () => {} } as CodeAccess, { persistent: true, namespace: "failed-message" });
  vi.mocked(codeMode.execute).mockRejectedValueOnce(new CodeModeError("SANDBOX_TYPE_ERROR"));
  vi.mocked(codeMode.readRequest).mockResolvedValueOnce({ version: 1, result: null, facts: [{ toolName: "testCase.get", phase: "read", complete: true, observedAt: "2026-11-27T00:00:00Z", parametersHash: "hash" }], plan: null, execution: { executionId: "failed-exec", requestId: "bound-id", status: "failed", calls: 3, incomplete: true } });
  const reply = await tools.invoke("code_execute", { code: "return null.field;" });
  expect(reply).toMatchObject({ error: { code: "SANDBOX_TYPE_ERROR" }, facts: [{ toolName: "testCase.get", complete: true }], execution: { status: "failed", calls: 3 }, plan: null });
  expect(tools.executions).toEqual([{ requestId: expect.any(String), executionId: "failed-exec", plan: null }]);
});
it("持久错误的JSON类型和位置继续交付给模型，恢复保留原预算及失败状态", async () => {
  const tools = new AssistantCodeTools({ check: async () => {} } as CodeAccess, { persistent: true, namespace: "json-diagnostic" });
  const issue = { reason: "undefined" as const, path: [1, 0] };
  vi.mocked(codeMode.execute).mockRejectedValueOnce(new CodeModeError("INVALID_JSON", "private-source", "result", issue));
  vi.mocked(codeMode.readRequest).mockResolvedValueOnce({ version: 1, result: null, facts: [], plan: null, execution: { executionId: "failed-exec", requestId: "bound-id", status: "failed", calls: 2, incomplete: true } });
  const reply = await tools.invoke("code_execute", { code: "return {value:undefined};" });
  expect(reply).toMatchObject({ error: { code: "INVALID_JSON", phase: "result", jsonIssue: issue }, execution: { status: "failed", calls: 2 }, plan: null });
  expect(JSON.stringify(reply)).not.toContain("private-source");
});
it.each([31, 32])("助手恢复失败事实的权限读取仍共享原预算（已用%s次）", async used => {
  const tools = new AssistantCodeTools({ check: async () => {} } as CodeAccess, { persistent: true, namespace: `failed-budget-${used}` });
  tools.context.budget.reserve(used);
  vi.mocked(codeMode.execute).mockRejectedValueOnce(new CodeModeError("SANDBOX_TYPE_ERROR"));
  vi.mocked(codeMode.readRequest).mockImplementationOnce(async () => {
    await readCapabilitySnapshot("fixture.read", {}, async () => ({ total: 42 }));
    return { version: 1, result: null, facts: [], plan: null, execution: { executionId: "failed-exec", requestId: "bound-id", status: "failed", calls: used, incomplete: true } };
  });
  const pending = tools.invoke("code_execute", { code: "return null.field;" });
  if (used === 31) await expect(pending).resolves.toHaveProperty("execution.status", "failed");
  else await expect(pending).rejects.toHaveProperty("code", "SANDBOX_TYPE_ERROR");
  expect(tools.context.budget.used).toBe(32);
  expect(tools.executions).toHaveLength(used === 31 ? 1 : 0);
});
it("模型必须取得精确读取契约后才能使用该能力，候选列表不能替代Schema", async () => {
  const read = vi.fn(async () => ({ total: 5 }));
  const access = { check: async () => {}, read } as unknown as CodeAccess;
  const tools = new AssistantCodeTools(access, { persistent: true, namespace: "discover-first" });
  vi.mocked(codeMode.execute).mockImplementationOnce(async current => {
    await current.read("workitem.list", {});
    return {} as never;
  });
  await expect(tools.invoke("code_execute", { code: "return true;" })).rejects.toHaveProperty("code", "CONTRACT_REQUIRED");
  expect(read).not.toHaveBeenCalled();
  vi.mocked(codeMode.search).mockResolvedValueOnce({ version: 1, candidates: [], domains: [], contracts: [{ name: "workitem.list" }] } as never);
  await tools.invoke("code_search", { names: ["workitem.list"] });
  vi.mocked(codeMode.execute).mockImplementationOnce(async current => ({ result: await current.read("workitem.list", {}), execution: { executionId: "exec" }, plan: null }) as never);
  await expect(tools.invoke("code_execute", { code: "return true;" })).resolves.toHaveProperty("result.total", 5);
});
it("服务端确认后的资源读取提示预取现行契约，未知、写能力与不可发现能力均跳过", async () => {
  const definitions = [
    { name: "workitem.get", kind: "read", inputSchema: { type: "object" }, outputSchema: { type: "object" }, description: "读取工作项" },
    { name: "workitem.children", kind: "read", inputSchema: { type: "object" }, outputSchema: { type: "object" }, description: "读取子项" },
    { name: "page.get", kind: "read", inputSchema: { type: "object" }, outputSchema: { type: "object" }, description: "读取页面" },
    { name: "workitem.create", kind: "write", inputSchema: { type: "object" }, outputSchema: { type: "object" }, description: "创建工作项" },
  ] as unknown as CodeAccess["tools"];
  const tools = new AssistantCodeTools({ tools: definitions, canDiscover: async tool => tool.name !== "page.get" } as CodeAccess,
    { persistent: true, namespace: "continuation-discovery", requestQuery: "继续原请求", readHints: ["workitem.get", "workitem.children", "workitem.create", "page.get", "unknown"] });
  vi.mocked(codeMode.search).mockImplementationOnce(searchCodeTools);
  const result = await tools.initialDiscovery();
  expect(result?.contracts.map(tool => tool.name)).toEqual(["workitem.get", "workitem.children"]);
  expect(codeMode.search).toHaveBeenLastCalledWith(expect.anything(), { names: ["workitem.get", "workitem.children"] });
});
it("续接读取提示合并当前需求契约，新领域请求不能被旧回执带回原业务", async () => {
  const definitions = [
    { name: "workitem.create", kind: "write", inputSchema: { type: "object" }, outputSchema: { type: "object" }, description: "创建工作项" },
    { name: "workitem.get", kind: "read", inputSchema: { type: "object" }, outputSchema: { type: "object" }, description: "读取工作项" },
    { name: "workitem.children", kind: "read", inputSchema: { type: "object" }, outputSchema: { type: "object" }, description: "读取子项" },
    { name: "page.get", kind: "read", inputSchema: { type: "object" }, outputSchema: { type: "object" }, description: "读取页面" },
  ] as unknown as CodeAccess["tools"];
  const access = { tools: definitions, canDiscover: async () => true } as CodeAccess;
  vi.mocked(codeMode.search).mockImplementation(searchCodeTools);
  const continuation = new AssistantCodeTools(access, { persistent: true, namespace: "merge-current", requestQuery: "继续创建父子任务", readHints: ["workitem.get", "workitem.children"] });
  expect((await continuation.initialDiscovery())?.contracts.map(tool => tool.name)).toEqual(["workitem.create", "workitem.get", "workitem.children"]);
  const newRequest = new AssistantCodeTools(access, { persistent: true, namespace: "new-request", requestQuery: "page.get 读取页面", readHints: ["workitem.get", "workitem.children"] });
  expect((await newRequest.initialDiscovery())?.contracts.map(tool => tool.name)).toEqual(["page.get"]);
});

it("助手将宿主真实契约字段诊断与原失败事实一同交给模型", async () => {
  const tools = new AssistantCodeTools({ check: async () => {} } as CodeAccess, { persistent: true, namespace: "schema-diagnostic" });
  const issue = { toolName: "fixture.read", locations: [{ path: ["items", "*"], fields: ["id"], complete: true }] };
  vi.mocked(codeMode.execute).mockRejectedValueOnce(new CodeModeError("SANDBOX_SCHEMA_FIELD_ERROR", "private", undefined, undefined, issue));
  vi.mocked(codeMode.readRequest).mockResolvedValueOnce({ version: 1, result: null, facts: [], plan: null, execution: { executionId: "failed", requestId: "bound", status: "failed", calls: 2, incomplete: true } });
  const reply = await tools.invoke("code_execute", { code: "return null;" });
  expect(reply).toMatchObject({ error: { code: "SANDBOX_SCHEMA_FIELD_ERROR", schemaIssue: issue }, execution: { status: "failed", calls: 2 } });
  expect(JSON.stringify(reply)).not.toContain("private");
});

it("助手原样传递失败复核所得当前读取值，失败执行状态保持", async () => {
  const tools = new AssistantCodeTools({ check: async () => {} } as CodeAccess, { persistent: true, namespace: "recovery-values" });
  vi.mocked(codeMode.execute).mockRejectedValueOnce(new CodeModeError("SANDBOX_SCHEMA_FIELD_ERROR"));
  const recovery = { complete: true, reads: [{ toolName: "fixture.read", parameters: {}, observedAt: "2026-12-01T13:00:00Z", value: { total: 3 } }] };
  vi.mocked(codeMode.readRequest).mockResolvedValueOnce({ version: 1, result: null, facts: [], recovery, plan: null, execution: { executionId: "failed", requestId: "bound", status: "failed", calls: 2, incomplete: true } });
  const reply = await tools.invoke("code_execute", { code: "return null;" });
  expect(reply).toMatchObject({ recovery, result: null, plan: null, execution: { status: "failed", calls: 2 }, error: { code: "SANDBOX_SCHEMA_FIELD_ERROR" } });
});

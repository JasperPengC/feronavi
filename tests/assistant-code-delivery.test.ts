// @vitest-environment node
import { expect, it, vi } from "vitest";
import { AssistantCodeTools } from "../src/server/services/assistant-code-mode.ts";
import { runAssistantLoop } from "../src/server/services/assistant-runtime.ts";
import { codeMode } from "../src/server/application/code-mode/service.ts";
import { codeExecuteSchema, type CodeReply } from "../src/shared/code-mode.ts";
import type { CodeAccess } from "../src/server/application/code-mode/types.ts";
import type { ProviderMessage } from "../src/server/services/assistant-provider.ts";

vi.mock("../src/server/application/code-mode/service.ts", () => ({ codeMode: {
  search: vi.fn(), readRequest: vi.fn(),
  execute: vi.fn(async (_access: unknown, input: unknown) => {
    const parsed = codeExecuteSchema.parse(input);
    return { version: 1, result: { total: 1 }, facts: [], plan: null,
      execution: { executionId: "execution", requestId: parsed.requestId, status: "completed", calls: 1, incomplete: false } };
  }),
} }));

const createTools = () => new AssistantCodeTools({ check: async () => {} } as CodeAccess, { persistent: true, namespace: crypto.randomUUID() });
const execute = { code: "return {total:1};", answerReady: true };
const discovery: ProviderMessage = { role: "system", content: JSON.stringify({ type: "assistant_code_discovery", contracts: [{ name: "fixture.read", version: "v1", inputSchema: { type: "object" }, outputSchema: { type: "object", properties: { total: { type: "integer" } } } }] }) };

it("显式交付仅在完整成功读取后关闭模型工具，助手参数不进入共享执行契约", async () => {
  const tools = createTools();
  const reply = await tools.invoke("code_execute", execute);
  expect(reply).toHaveProperty("result.total", 1);
  expect(tools.definitions()).toEqual([]);
  await expect(tools.invoke("code_execute", { code: "return true;" })).rejects.toThrow();
  tools.resumePlanning();
  expect(tools.definitions().map(tool => tool.function.name)).toEqual(["code_search", "code_execute"]);
});

it("未声明交付的脚本保留后续多脚本规划", async () => {
  const tools = createTools();
  await tools.invoke("code_execute", { code: "return true;" });
  expect(tools.definitions()).toHaveLength(2);
  await tools.invoke("code_execute", { code: "return true;", answerReady: false });
  expect(tools.definitions()).toHaveLength(2);
});

it("交付标记只在下轮取工具时生效，同轮已提供的多个脚本仍全部执行", async () => {
  const tools = createTools();
  expect(tools.definitions()).toHaveLength(2);
  await tools.invoke("code_execute", execute);
  await expect(tools.invoke("code_execute", { code: "return true;" })).resolves.toHaveProperty("result.total", 1);
  expect(tools.definitions()).toHaveLength(2);
  await tools.invoke("code_execute", execute);
  expect(tools.definitions()).toEqual([]);
});

it.each([
  { status: "failed", incomplete: true, plan: null },
  { status: "completed", incomplete: true, plan: null },
  { status: "completed", incomplete: false, plan: { planId: "plan", resourceUri: "feronavi://code/plans/plan", hash: "hash", version: 1, steps: 1 } },
])("失败、不完整或待确认计划保留规划路径（%j）", async state => {
  const tools = createTools();
  vi.mocked(codeMode.execute).mockResolvedValueOnce({ version: 1, result: {}, facts: [], plan: state.plan,
    execution: { executionId: "execution", requestId: "request", status: state.status, incomplete: state.incomplete, calls: 1 } } as CodeReply);
  await tools.invoke("code_execute", execute);
  expect(tools.definitions()).toHaveLength(2);
});

it("交付请求不销毁规划契约，省略仅用于下一轮模型上下文且业务事实完整保留", async () => {
  const tools = createTools(), messages = [discovery];
  let turns = 0;
  const answer = await runAssistantLoop({ mode: "code", request: "只输出JSON", messages,
    tools: () => tools.definitions(), invoke: (name, args) => tools.invoke(name, args),
    resumePlanning: () => { tools.resumePlanning(); return true; },
    turn: async (context, definitions) => {
      if (++turns === 1) return { content: "", calls: [{ id: "read", name: "code_execute", arguments: JSON.stringify(execute) }] };
      expect(definitions).toEqual([]);
      expect(JSON.parse(context[0]!.content!)).toMatchObject({ contracts: [{ name: "fixture.read", version: "v1" }], schemasOmittedForAnswer: true });
      expect(context[0]!.content).not.toContain("outputSchema");
      expect(JSON.parse(context.find(message => message.tool_call_id === "read")!.content!)).toMatchObject({ result: { total: 1 }, execution: { status: "completed", incomplete: false } });
      return { content: '{"total":1}', calls: [] };
    }, check: async () => {}, status: async () => {},
  });
  expect(answer).toBe('{"total":1}');
  expect(turns).toBe(2);
  expect(messages[0]!.content).toContain("outputSchema");
});

it.each(["read-coverage", "empty", "format"])("交付后的%s纠正恢复原规划契约，仍使用同一执行上下文", async reason => {
  const tools = createTools(), context = tools.context, messages = [discovery];
  let turns = 0;
  const answer = await runAssistantLoop({ mode: "code", request: "只输出JSON", messages,
    tools: () => tools.definitions(), invoke: (name, args) => tools.invoke(name, args),
    resumePlanning: () => { tools.resumePlanning(); return true; },
    retryIncompleteResponse: () => reason === "read-coverage" && turns === 2 ? "仍有用户引用未读取，请继续核验。" : undefined,
    turn: async (messages, definitions) => {
      ++turns;
      if (turns === 1) return { content: "", calls: [{ id: "read", name: "code_execute", arguments: JSON.stringify(execute) }] };
      if (turns === 2) {
        expect(definitions).toEqual([]);
        return { content: reason === "empty" ? "" : reason === "format" ? "正文未按JSON交付" : '{"total":1}', calls: [] };
      }
      expect(definitions).toHaveLength(2);
      expect(messages[0]!.content).toContain("outputSchema");
      expect(tools.context).toBe(context);
      return { content: '{"total":1}', calls: [] };
    }, check: async () => {}, status: async () => {},
  });
  expect(answer).toBe('{"total":1}');
  expect(turns).toBe(3);
});

it("交付阶段供应商误返回工具调用时不执行未提供的操作，纠正后才恢复规划", async () => {
  const tools = createTools(), invoked: string[] = [];
  let turns = 0;
  const answer = await runAssistantLoop({ mode: "code", messages: [discovery], tools: () => tools.definitions(),
    invoke: async (name, args) => { invoked.push(name); return tools.invoke(name, args); },
    resumePlanning: () => { tools.resumePlanning(); return true; },
    turn: async (_messages, definitions) => {
      ++turns;
      if (turns === 1) return { content: "", calls: [{ id: "read", name: "code_execute", arguments: JSON.stringify(execute) }] };
      if (turns === 2) { expect(definitions).toEqual([]); return { content: "", calls: [{ id: "unoffered", name: "code_execute", arguments: '{"code":"return false;"}' }] }; }
      expect(definitions).toHaveLength(2);
      return { content: "已核验一条记录。", calls: [] };
    }, check: async () => {}, status: async () => {},
  });
  expect(answer).toBe("已核验一条记录。");
  expect(invoked).toEqual(["code_execute"]);
});

it("规划期限到达后不因交付正文纠正重新开放工具", async () => {
  const tools = createTools(), controller = new AbortController();
  let turns = 0, resumed = 0;
  const answer = await runAssistantLoop({ mode: "code", messages: [discovery], tools: () => tools.definitions(), planningSignal: controller.signal,
    invoke: (name, args) => tools.invoke(name, args),
    resumePlanning: () => { resumed++; tools.resumePlanning(); return true; },
    retryIncompleteResponse: () => "尚有读取未完成。",
    turn: async (_messages, definitions) => {
      if (++turns === 1) return { content: "", calls: [{ id: "read", name: "code_execute", arguments: JSON.stringify(execute) }] };
      expect(definitions).toEqual([]); controller.abort(); return { content: "尚有读取未完成，无法确认总数。", calls: [] };
    }, check: async () => {}, status: async () => {},
  });
  expect(answer).toBe("尚有读取未完成，无法确认总数。");
  expect(resumed).toBe(0);
});

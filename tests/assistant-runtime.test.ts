// @vitest-environment node
import { expect, it, vi } from "vitest";
import { runAssistantLoop, codeAnswerMessages, codePlanningMessages, codeStateFactReferences } from "../src/server/services/assistant-runtime.ts";
import { CODE_LIMITS } from "../src/server/application/code-mode/limits.ts";
it("restores the planning turn after a model timeout with the original tool receipt", async () => {
  const timeout = new Error("模型服务暂不可用", { cause: new DOMException("timed out", "TimeoutError") });
  const originalReceipt = { id: "parent-1" };
  const messages = [{ role: "tool", tool_call_id: "parent", content: JSON.stringify(originalReceipt) }];
  const invoke = vi.fn(async () => ({ id: "child-1", parentId: originalReceipt.id }));
  const turn = vi.fn()
    .mockRejectedValueOnce(timeout)
    .mockImplementationOnce(async history => {
      expect(history[0]).toEqual({ role: "tool", tool_call_id: "parent", content: JSON.stringify(originalReceipt) });
      return { content: "", calls: [{ id: "child", name: "prepare", arguments: '{"parentId":"parent-1"}' }] };
    })
    .mockResolvedValueOnce({ content: "已读取父子项。", calls: [] });
  const result = await runAssistantLoop({ messages, tools: [{}], turn, invoke, check: async () => {}, status: async () => {} });
  expect(result).toBe("已读取父子项。");
  expect(turn).toHaveBeenCalledTimes(3);
  expect(invoke).toHaveBeenCalledExactlyOnceWith("prepare", { parentId: "parent-1" });
});

it("ends planning after one timeout recovery and honors an expired planning deadline", async () => {
  const timeout = new DOMException("timed out", "TimeoutError");
  const turn = vi.fn().mockRejectedValue(timeout);
  const invoke = vi.fn();
  const base = { messages: [], tools: [{}], turn, invoke, check: async () => {}, status: async () => {} };
  await expect(runAssistantLoop(base)).rejects.toBe(timeout);
  expect(turn).toHaveBeenCalledTimes(2);
  const deadline = new AbortController();
  turn.mockClear().mockImplementationOnce(async () => { deadline.abort(); throw timeout; });
  await expect(runAssistantLoop({ ...base, messages: [], planningSignal: deadline.signal })).rejects.toBe(timeout);
  expect(turn).toHaveBeenCalledTimes(1);
  expect(invoke).not.toHaveBeenCalled();
});

it.each(["tools", "code"] as const)("%s待确认建议允许先交付确认提示，不能为最终JSON重复规划", async mode => {
  let pending = false;
  const turn = vi.fn().mockResolvedValueOnce({ content: "", calls: [{ id: "proposal", name: "prepare", arguments: "{}" }] })
    .mockResolvedValue({ content: "建议已准备，请确认父任务后继续创建子任务。", calls: [] });
  const result = await runAssistantLoop({ mode, request: '创建父子任务，最后一行输出JSON。', pendingConfirmation: () => pending,
    messages: [], tools: [{}], turn, invoke: async () => { pending = true; return { confirmationRequired: true }; }, check: async () => {}, status: async () => {} });
  expect(result).toContain("请核对操作卡并确认");
  expect(turn).toHaveBeenCalledTimes(1);
});
it("确认后没有待确认操作时仍执行原请求的最终JSON格式约束", async () => {
  const turn = vi.fn().mockResolvedValueOnce({ content: "已核验完成", calls: [] })
    .mockResolvedValue({ content: '{"created":2,"linked":true}', calls: [] });
  const result = await runAssistantLoop({ request: "最后一行输出JSON。", pendingConfirmation: () => false, messages: [], tools: [{}], turn,
    invoke: async () => ({}), check: async () => {}, status: async () => {} });
  expect(result).toBe('{"created":2,"linked":true}');
  expect(turn).toHaveBeenCalledTimes(2);
});
it.each(["tools", "code"] as const)("%s补齐检查不会耗尽独立格式纠正，剩余建议登记后仍等待确认", async mode => {
  const proposals: Record<string, unknown>[] = [];
  const toolsByTurn: unknown[][] = [];
  let turns = 0;
  const result = await runAssistantLoop({ mode, request: "继续补齐缺少的子任务，最后一行输出JSON。",
    messages: [{ role: "system", content: '已确认父任务回执：{"id":"parent-1"}' }], tools: [{}],
    pendingConfirmation: () => proposals.length > 0,
    retryIncompleteResponse: () => "父任务回读不代表原请求完成，请登记剩余子任务待确认建议。",
    turn: async (_messages, tools) => {
      toolsByTurn.push(tools);
      turns++;
      if (turns === 1) return { content: '{"created":1,"linked":false}', calls: [] };
      if (turns === 2) return { content: "接下来准备缺少的子任务建议。", calls: [] };
      return tools.length
        ? { content: "", calls: [{ id: "child", name: "prepare", arguments: '{"parentId":"parent-1","type":"SUBTASK"}' }] }
        : { content: '{"created":1,"linked":false}', calls: [] };
    },
    invoke: async (_name, args) => { proposals.push(args); return { confirmationRequired: true }; },
    check: async () => {}, status: async () => {},
  });
  expect(proposals).toEqual([{ parentId: "parent-1", type: "SUBTASK" }]);
  expect(toolsByTurn).toEqual([[{}], [{}], [{}]]);
  expect(result).toContain("请核对操作卡并确认");
});
it("补齐与格式各纠正一次后停止规划，持续格式错误不会无限请求或执行", async () => {
  const toolsByTurn: unknown[][] = [];
  const invoke = vi.fn();
  await expect(runAssistantLoop({ request: "继续补齐，最后一行输出JSON。", messages: [], tools: [{}],
    retryIncompleteResponse: () => "请检查剩余步骤。",
    turn: async (_messages, tools) => { toolsByTurn.push(tools); return { content: "仍未完成。", calls: [] }; },
    invoke, check: async () => {}, status: async () => {},
  })).rejects.toHaveProperty("code", "INVALID_MODEL_OUTPUT");
  expect(toolsByTurn).toEqual([[{}], [{}], [{}], [], []]);
  expect(invoke).not.toHaveBeenCalled();
});
it.each(["tools", "code"] as const)("%s准备成功后宿主直接交付确认卡，不再依赖模型生成控制提示", async mode => {
  let pending = false;
  const available: unknown[][] = [];
  await runAssistantLoop({ mode, pendingConfirmation: () => pending, messages: [], tools: [{}],
    turn: async (_messages, tools) => {
      available.push(tools);
      return available.length === 1 ? { content: "", calls: [{ id: "prepare", name: "prepare", arguments: "{}" }] } : { content: "父任务建议已准备，请确认后继续。", calls: [] };
    }, invoke: async () => { pending = true; return { confirmationRequired: true }; }, check: async () => {}, status: async () => {} });
  expect(available).toEqual([[{}]]);
});
it.each(["tools", "code"] as const)("%s规划期限已过时跳过工具规划，保留最终无工具回答", async mode => {
  const controller = new AbortController();
  controller.abort();
  const invoke = vi.fn();
  const turn = vi.fn().mockResolvedValue({ content: "尚未取得业务事实。", calls: [] });
  const result = await runAssistantLoop({ mode, planningSignal: controller.signal, messages: [], tools: [{}], turn, invoke, check: async () => {}, status: async () => {} });
  expect(result).toBe("尚未取得业务事实。");
  expect(turn).toHaveBeenCalledTimes(1);
  expect(turn.mock.calls[0]![1]).toEqual([]);
  expect(invoke).not.toHaveBeenCalled();
});
it.each(["tools", "code"] as const)("%s规划期间到期不触发空正文或漏读纠正，也不执行过期调用", async mode => {
  for (const calls of [[], [{ id: "expired", name: "read", arguments: "{}" }]]) {
    const controller = new AbortController();
    const invoke = vi.fn();
    const correction = vi.fn(() => "补充缺失读取");
    const toolsByTurn: unknown[][] = [];
    const result = await runAssistantLoop({ mode, planningSignal: controller.signal, messages: [], tools: [{}],
      turn: async (_messages, tools) => {
        toolsByTurn.push(tools);
        if (toolsByTurn.length === 1) { controller.abort(); return { content: "", calls }; }
        return { content: "查询未完成，不能推断结果。", calls: [] };
      }, invoke, retryIncompleteResponse: correction, check: async () => {}, status: async () => {} });
    expect(result).toBe("查询未完成，不能推断结果。");
    expect(toolsByTurn).toEqual([[{}], []]);
    expect(invoke).not.toHaveBeenCalled();
    expect(correction).not.toHaveBeenCalled();
  }
});
it.each(["tools", "code"] as const)("%s规划到期时已完整返回的最终正文直接交付，不丢弃后再请求", async mode => {
  const controller = new AbortController();
  const invoke = vi.fn();
  const correction = vi.fn(() => "继续读取");
  const turn = vi.fn(async () => { controller.abort(); return { content: "已核验的完整答复。", calls: [] }; });
  const result = await runAssistantLoop({ mode, planningSignal: controller.signal, messages: [], tools: [{}], turn, invoke,
    retryIncompleteResponse: correction, check: async () => {}, status: async () => {} });
  expect(result).toBe("已核验的完整答复。");
  expect(turn).toHaveBeenCalledTimes(1);
  expect(correction).not.toHaveBeenCalled();
  expect(invoke).not.toHaveBeenCalled();
});
it("宿主状态只引用完整匹配的累计前缀，新观测与重复发生的读取仍保留", () => {
  const first = { toolName: "workitem.list", phase: "read" as const, observedAt: "2026-11-27T00:00:00Z", parametersHash: "a", complete: false };
  const changed = { ...first, observedAt: "2026-11-27T00:00:01Z", complete: true };
  const messages = [
    { role: "assistant", tool_calls: [{ id: "first", function: { name: "code_execute" } }, { id: "second", function: { name: "code_execute" } }] },
    { role: "tool", tool_call_id: "first", content: JSON.stringify({ version: 1, execution: { status: "completed" }, facts: [first] }) },
    { role: "tool", tool_call_id: "second", content: JSON.stringify({ version: 1, execution: { status: "completed" }, facts: [first, first] }) },
  ];
  const before = structuredClone(messages);
  expect(codeStateFactReferences(messages, [first, first, changed])).toEqual({ facts: [changed], factsRetainedInToolResult: "second" });
  expect(JSON.parse(messages[2]!.content!).facts).toHaveLength(2);
  expect(messages).toEqual(before);
});
it.each(["other_tool", "code_search"])("%s的同名字段不能让宿主省略事实", name => {
  const fact = { toolName: "testCase.get", phase: "read" as const, observedAt: "now", parametersHash: "a", complete: true };
  const messages = [
    { role: "assistant", tool_calls: [{ id: "business", function: { name } }] },
    { role: "tool", tool_call_id: "business", content: JSON.stringify({ version: 1, execution: {}, facts: [fact] }) },
  ];
  expect(codeStateFactReferences(messages, [fact])).toEqual({ facts: [fact] });
});
it("事实变化或回复损坏时保留完整宿主事实，不以相同工具名及参数哈希代替精确相等", () => {
  const fact = { toolName: "testCase.get", phase: "read" as const, observedAt: "now", parametersHash: "a", complete: false, error: { code: "FORBIDDEN", message: "denied" } };
  const messages = [
    { role: "assistant", tool_calls: [{ id: "old", function: { name: "code_execute" } }, { id: "broken", function: { name: "code_execute" } }] },
    { role: "tool", tool_call_id: "old", content: JSON.stringify({ version: 1, execution: {}, facts: [{ ...fact, complete: true }] }) },
    { role: "tool", tool_call_id: "broken", content: "{" },
  ];
  expect(codeStateFactReferences(messages, [fact])).toEqual({ facts: [fact] });
});
it("多次脚本的累计宿主事实只传一次，保留失败结果与新事实，反复投影不丢引用", () => {
  const first = { toolName: "testCase.get", phase: "read" as const, observedAt: "first", parametersHash: "a", complete: true };
  const second = { ...first, observedAt: "second", complete: false, error: { code: "FORBIDDEN", message: "denied" } };
  const messages = [
    { role: "assistant", tool_calls: [{ id: "failed", function: { name: "code_execute" } }] },
    { role: "tool", tool_call_id: "failed", content: JSON.stringify({ version: 1, result: null, facts: [first], error: { code: "SANDBOX_TYPE_ERROR" }, execution: { status: "failed", incomplete: true } }) },
    { role: "assistant", tool_calls: [{ id: "recovered", function: { name: "code_execute" } }] },
    { role: "tool", tool_call_id: "recovered", content: JSON.stringify({ version: 1, result: { count: 1 }, facts: [first, second], execution: { status: "completed", incomplete: true }, plan: { planId: "p" } }) },
  ];
  const projected = codePlanningMessages(messages);
  const old = JSON.parse(projected[1]!.content!);
  const current = JSON.parse(projected[3]!.content!);
  expect(old).toMatchObject({ result: null, facts: [first], error: { code: "SANDBOX_TYPE_ERROR" }, execution: { status: "failed" } });
  expect(current).toMatchObject({ result: { count: 1 }, facts: [second], factsPrefix: { toolCallId: "failed", count: 1 }, execution: { incomplete: true }, plan: { planId: "p" } });
  expect(codePlanningMessages(projected)).toEqual(projected);
  const third = { ...first, observedAt: "third" };
  const extended = [...projected,
    { role: "assistant", tool_calls: [{ id: "third", function: { name: "code_execute" } }] },
    { role: "tool", tool_call_id: "third", content: JSON.stringify({ version: 1, execution: { status: "completed" }, facts: [first, second, third] }) },
  ];
  const next = codePlanningMessages(extended);
  expect(JSON.parse(next[5]!.content!)).toMatchObject({ facts: [third], factsPrefix: { toolCallId: "recovered", count: 2 } });
  expect(codeStateFactReferences(next, [first, second, third])).toEqual({ facts: [], factsRetainedInToolResult: "third" });
  expect(codeStateFactReferences(next, [first, second, third, { ...third, observedAt: "late" }])).toEqual({ facts: [{ ...third, observedAt: "late" }], factsRetainedInToolResult: "third" });
  expect(JSON.parse(messages[3]!.content!).facts).toEqual([first, second]);
});
it("业务返回的同名事实不参与前缀投影，变更或错误引用保留原消息", () => {
  const first = { toolName: "testCase.get", complete: true };
  const messages = [
    { role: "assistant", tool_calls: [{ id: "business", function: { name: "code_search" } }, { id: "first", function: { name: "code_execute" } }, { id: "changed", function: { name: "code_execute" } }, { id: "broken", function: { name: "code_execute" } }] },
    { role: "tool", tool_call_id: "business", content: JSON.stringify({ version: 1, execution: {}, facts: [first] }) },
    { role: "tool", tool_call_id: "first", content: JSON.stringify({ version: 1, execution: {}, facts: [first] }) },
    { role: "tool", tool_call_id: "changed", content: JSON.stringify({ version: 1, execution: {}, facts: [{ ...first, complete: false }] }) },
    { role: "tool", tool_call_id: "broken", content: JSON.stringify({ version: 1, execution: {}, facts: [first], factsPrefix: { toolCallId: "missing", count: 1 } }) },
  ];
  expect(codePlanningMessages(messages)).toEqual(messages);
});
it.each(["tools", "code"] as const)("%s装载契约后空规划保留查询能力，不能提前关闭工具", async mode => {
  const invoke = vi.fn().mockResolvedValueOnce({ loaded: true }).mockResolvedValueOnce({ total: 5 });
  let requests = 0;
  const result = await runAssistantLoop({ mode, messages: [], tools: [{}],
    turn: async (_messages, tools) => {
      requests++;
      if (requests === 1) return { content: "", calls: [{ id: "load", name: "discover", arguments: "{}" }] };
      if (requests === 2) return { content: "", calls: [] };
      if (requests === 3) {
        expect(tools).toEqual([{}]);
        return { content: "", calls: [{ id: "read", name: "read", arguments: "{}" }] };
      }
      return { content: '{"total":5}', calls: [] };
    }, invoke, check: async () => {}, status: async () => {},
  });
  expect(result).toBe('{"total":5}');
  expect(invoke.mock.calls.map(call => call[0])).toEqual(["discover", "read"]);
  expect(requests).toBe(4);
});
it.each(["tools", "code"] as const)("%s最终正文为空时只纠正一次，保留证据且不重新执行业务", async mode => {
  const invoke = vi.fn();
  const turn = vi.fn().mockResolvedValueOnce({ content: "完成", calls: [] })
    .mockResolvedValueOnce({ content: " \n", calls: [] })
    .mockResolvedValueOnce({ content: '{"total":5}', calls: [] });
  const messages: import("../src/server/services/assistant-provider.ts").ProviderMessage[] = [{ role: "tool", tool_call_id: "read", content: '{"total":5}' }];
  const result = await runAssistantLoop({ mode, messages, tools: [], turn, invoke, check: async () => {}, status: async () => {} });
  expect(result).toBe('{"total":5}');
  expect(turn).toHaveBeenCalledTimes(3);
  expect(turn.mock.calls.at(-1)?.[1]).toEqual([]);
  expect(messages[0]).toEqual({ role: "tool", tool_call_id: "read", content: '{"total":5}' });
  expect(invoke).not.toHaveBeenCalled();
});
it.each(["tools", "code"] as const)("%s纠正后仍无最终正文时明确拒绝，不能成功保存空答复", async mode => {
  const turn = vi.fn().mockResolvedValue({ content: "", calls: [] });
  await expect(runAssistantLoop({ mode, messages: [], tools: [], turn, invoke: async () => null, check: async () => {}, status: async () => {} }))
    .rejects.toMatchObject({ code: "INVALID_MODEL_OUTPUT" });
  expect(turn).toHaveBeenCalledTimes(3);
});
it.each(["tools", "code"] as const)("%s最终答复阶段的宿主提醒不伪造用户请求，并保留用户指定格式", async mode => {
  const question = '最后一行输出JSON：{"affectedTasks":数字,"coveredCases":数字}。';
  const messages: import("../src/server/services/assistant-provider.ts").ProviderMessage[] = [{ role: "user", content: question }];
  let turns = 0;
  const answer = await runAssistantLoop({ mode, messages, tools: [{}],
    turn: async (supplied, tools) => {
      if (++turns === 1) return { content: "完成", calls: [] };
      expect(tools).toEqual([]);
      expect(supplied.filter(message => message.role === "user")).toEqual([{ role: "user", content: question }]);
      expect(supplied.at(-1)).toMatchObject({ role: "system", content: expect.stringContaining("用户明确要求的输出格式") });
      return { content: '{"affectedTasks":3,"coveredCases":1}', calls: [] };
    },
    invoke: async () => null, check: async () => {}, status: async () => {},
  });
  expect(answer).toBe('{"affectedTasks":3,"coveredCases":1}');
});
it.each(["tools", "code"] as const)("%s已有完整终结答复时直接交付，不重复请求模型且保留业务证据", async mode => {
  const messages: import("../src/server/services/assistant-provider.ts").ProviderMessage[] = [];
  let requests = 0;
  const statuses: string[] = [];
  const result = await runAssistantLoop({ mode, messages, tools: [{}],
    turn: async () => {
      requests++;
      if (requests === 1) return { content: "", calls: [{ id: "read", name: "code_execute", arguments: '{"code":"return 3"}' }] };
      if (requests === 2) return { content: "根据刚刚核验的工作项列表，共有3项。", calls: [] };
      throw new Error("已完成的正文不应再次生成");
    }, invoke: async () => ({ result: { total: 3 }, facts: [{ toolName: "workitem.list", complete: true }] }),
    check: async () => {}, status: async phase => { statuses.push(phase); },
  });
  expect(result).toBe("根据刚刚核验的工作项列表，共有3项。");
  expect(requests).toBe(2);
  expect(statuses.at(-1)).toBe("answering");
  expect(JSON.parse(messages.find(message => message.role === "tool")!.content!)).toMatchObject({ result: { total: 3 }, facts: [{ toolName: "workitem.list", complete: true }] });
});
it("Code Mode终结答复仍执行UTF-8字节限制", async () => {
  await expect(runAssistantLoop({ mode: "code", messages: [], tools: [{}],
    turn: async () => ({ content: "汉".repeat(Math.ceil(CODE_LIMITS.resultBytes / 3)), calls: [] }),
    invoke: async () => null, check: async () => {}, status: async () => {},
  })).rejects.toMatchObject({ code: "OUTPUT_LIMIT_EXCEEDED" });
});
it("供应商省略无参数发现工具的JSON时按空对象调用，损坏的非空JSON仍拒绝", async () => {
  const received: { name: string; args: Record<string, unknown> }[] = [];
  let turns = 0;
  const messages: import("../src/server/services/assistant-provider.ts").ProviderMessage[] = [];
  await runAssistantLoop({ messages, tools: [{}], turn: async () => ++turns === 1 ? { content: "", calls: [
    { id: "discover", name: "assistant_workflows", arguments: "" },
    { id: "broken", name: "assistant_loadWorkflow", arguments: '{"workflow":' },
  ] } : { content: "已读取支持的流程。", calls: [] },
  invoke: async (name, args) => { received.push({ name, args }); return { workflows: ["workitems"] }; },
  check: async () => {}, status: async () => {},
  });
  expect(received).toEqual([{ name: "assistant_workflows", args: {} }]);
  expect(JSON.parse(messages.find(message => message.tool_call_id === "broken")!.content!)).toHaveProperty("error");
});
it("规划时重复精确契约只保留最新完整Schema，版本变化与业务结果不会丢失", () => {
  const contract = { name: "workitem.list", version: "v1", inputSchema: { type: "object" }, outputSchema: { type: "array" } };
  const search = (id: string, value = contract) => [
    { role: "assistant", tool_calls: [{ id, function: { name: "code_search", arguments: "{}" } }] },
    { role: "tool", tool_call_id: id, content: JSON.stringify({ contracts: [value], candidates: [{ name: "workitem.get" }] }) },
  ];
  const business = { role: "tool", tool_call_id: "business", content: '{"result":{"inputSchema":"business-value"},"facts":[{"complete":false}]}' };
  const messages = [...search("old"), business, ...search("new"), ...search("changed", { ...contract, version: "v2" })];
  const projected = codePlanningMessages(messages);
  expect(JSON.parse(projected[1]!.content!)).toMatchObject({ contracts: [{ name: "workitem.list", version: "v1", schemaRetainedInToolResult: "new" }], candidates: [{ name: "workitem.get" }] });
  expect(projected[1]!.content).not.toContain("inputSchema");
  expect(projected[4]!.content).toContain("inputSchema");
  expect(projected[6]!.content).toContain("inputSchema");
  expect(projected[2]).toEqual(business);
  expect(messages[1]!.content).toContain("inputSchema");
});
it("最终回答仅精简已完成发现的Schema，完整执行结果、失败事实和计划原样保留", () => {
  const messages: import("../src/server/services/assistant-provider.ts").ProviderMessage[] = [
    { role: "assistant", tool_calls: [{ id: "search", function: { name: "code_search", arguments: "{}" } }, { id: "execute", function: { name: "code_execute", arguments: '{"code":"return true"}' } }] },
    { role: "tool", tool_call_id: "search", content: JSON.stringify({ contracts: [{ name: "workitem.list", kind: "read", version: "v", description: "读取工作项", inputSchema: { type: "object", properties: { projectId: { type: "string" } } }, outputSchema: { type: "object" } }], candidates: [{ name: "workitem.get", domain: "workitem", kind: "read", description: "详情" }], version: 1 }) },
    { role: "tool", tool_call_id: "execute", content: JSON.stringify({ result: { count: 3 }, facts: [{ complete: false, error: { code: "FORBIDDEN" } }], execution: { incomplete: true }, plan: { hash: "h" } }) },
  ];
  const projected = codeAnswerMessages(messages);
  expect(projected[0]).toEqual(messages[0]);
  expect(projected[2]).toEqual(messages[2]);
  expect(projected[1]!.content).not.toContain("inputSchema");
  expect(projected[1]!.content).not.toContain("outputSchema");
  expect(JSON.parse(projected[1]!.content!)).toMatchObject({ contracts: [{ name: "workitem.list", version: "v" }], schemasOmittedForAnswer: true });
  expect(messages[1]!.content).toContain("inputSchema");
});
it("宿主预取契约参与规划去重及最终精简，不裁剪业务工具返回的同名数据", () => {
  const contract = { name: "testCase.get", version: "v1", inputSchema: { type: "object" }, outputSchema: { type: "object" } };
  const initial = { role: "system", content: JSON.stringify({ type: "assistant_code_discovery", contracts: [contract] }) };
  const business = { role: "tool", tool_call_id: "read", content: JSON.stringify({ type: "assistant_code_discovery", contracts: [contract], result: { count: 1 } }) };
  const messages = [initial, { role: "assistant", tool_calls: [{ id: "search", function: { name: "code_search" } }] }, { role: "tool", tool_call_id: "search", content: JSON.stringify({ contracts: [contract] }) }, business];
  const planning = codePlanningMessages(messages);
  expect(JSON.parse(planning[0]!.content!).contracts[0]).not.toHaveProperty("inputSchema");
  expect(JSON.parse(planning[2]!.content!).contracts[0]).toHaveProperty("inputSchema");
  const answer = codeAnswerMessages(messages);
  expect(JSON.parse(answer[0]!.content!).contracts[0]).not.toHaveProperty("inputSchema");
  expect(planning[3]).toEqual(business);
  expect(answer[3]).toEqual(business);
  expect(initial.content).toContain("inputSchema");
});
it("外部MCP点分名称与助手发现共用Schema投影，执行事实不被裁剪", () => {
  const messages = [
    { role: "assistant", tool_calls: [{ id: "find", function: { name: "code.search", arguments: "{}" } }] },
    { role: "tool", tool_call_id: "find", content: JSON.stringify({ contracts: [{ name: "workitem.get", version: "v1", inputSchema: { type: "object" }, outputSchema: { type: "object" } }] }) },
    { role: "tool", tool_call_id: "read", content: '{"result":{"outputSchema":"business"},"facts":[{"complete":false}]}' },
  ];
  const projected = codeAnswerMessages(messages);
  expect(JSON.parse(projected[1]!.content!)).toMatchObject({ contracts: [{ name: "workitem.get", version: "v1" }], schemasOmittedForAnswer: true });
  expect(projected[1]!.content).not.toContain("inputSchema");
  expect(projected[2]).toEqual(messages[2]);
});
it("Code Mode在模型请求前计算完整历史和工具定义的上下文字节", async () => {
  let requested = false;
  await expect(runAssistantLoop({ mode: "code", messages: [{ role: "system", content: "汉".repeat(Math.ceil(CODE_LIMITS.intermediateBytes / 3)) }], tools: [{}],
    turn: async () => { requested = true; return { content: "", calls: [] }; }, invoke: async () => null, check: async () => {}, status: async () => {} })).rejects.toHaveProperty("code", "CONTEXT_LIMIT_EXCEEDED");
  expect(requested).toBe(false);
});
it("Code Mode工具参数也计入整轮上下文，超限前停止宿主操作", async () => {
  let turns = 0, invoked = false;
  const messages: import("../src/server/services/assistant-provider.ts").ProviderMessage[] = [{ role: "system", content: "x".repeat(CODE_LIMITS.intermediateBytes - CODE_LIMITS.envelopeBytes - 4096) }];
  const answer = await runAssistantLoop({ mode: "code", messages, tools: [{}], turn: async () => ++turns === 1 ? { content: "", calls: [{ id: "c", name: "code_execute", arguments: JSON.stringify({ code: "x".repeat(8192) }) }] } : { content: "查询未完成", calls: [] },
    invoke: async () => { invoked = true; return null; }, check: async () => {}, status: async () => {} });
  expect(invoked).toBe(false);
  expect(answer).toBe("查询未完成");
});
it("Code Mode传递完整有界JSON，长源码和结果不使用旧字符预览截断", async () => {
  const value = { result: "汉".repeat(15000), facts: [{ complete: false }], plan: { planId: "p" } };
  const messages: import("../src/server/services/assistant-provider.ts").ProviderMessage[] = [];
  let turns = 0, source = "";
  await runAssistantLoop({ mode: "code", messages, tools: [{}], turn: async () => ++turns === 1 ? { content: "", calls: [{ id: "c", name: "code_execute", arguments: JSON.stringify({ code: "x".repeat(20000) }) }] } : { content: "完成", calls: [] }, invoke: async (_name,args) => { source=String(args.code);return value; }, check:async()=>{},status:async()=>{} });
  expect(source).toHaveLength(20000);
  expect(JSON.parse(messages.find(m=>m.role==="tool")!.content!)).toEqual(value);
});
it("Code Mode参数限制按UTF-8字节计，超限不调用宿主", async () => {
  const messages: import("../src/server/services/assistant-provider.ts").ProviderMessage[] = [];
  let turns=0, invoked=false;
  await runAssistantLoop({ mode:"code", messages, tools:[{}],turn:async()=>++turns===1?{content:"",calls:[{id:"c",name:"code_execute",arguments:JSON.stringify({code:"汉".repeat(100000)})}]}:{content:"不足",calls:[]},invoke:async()=>{invoked=true;return null;},check:async()=>{},status:async()=>{} });
  expect(invoked).toBe(false);
  expect(messages.find(m=>m.role==="tool")!.content).toContain("PARAMETER_LIMIT_EXCEEDED");
});
it("未完成读取只纠正一次，持续缺失不能导致无界重试", async () => {
  const correction = vi.fn(() => "仍缺少原问题指定对象的读取");
  const turn = vi.fn(async () => ({ content: "未完成全部读取", calls: [] }));
  const invoke = vi.fn();
  expect(await runAssistantLoop({ mode: "code", messages: [], tools: [{}], turn, invoke,
    retryIncompleteResponse: correction, check: async () => {}, status: async () => {} })).toBe("未完成全部读取");
  expect(correction).toHaveBeenCalledTimes(1);
  expect(turn).toHaveBeenCalledTimes(2);
  expect(invoke).not.toHaveBeenCalled();
});
it("第六轮不再要求补查，读取纠正不增加原六轮上限", async () => {
  let turns = 0;
  const correction = vi.fn(() => "补查");
  const invoke = vi.fn(async () => ({}));
  const result = await runAssistantLoop({ mode: "code", messages: [], tools: [{}],
    turn: async () => ++turns <= 5 ? { content: "", calls: [{ id: `read-${turns}`, name: "code_execute", arguments: "{}" }] } : { content: "部分读取尚未完成", calls: [] },
    invoke, retryIncompleteResponse: correction, check: async () => {}, status: async () => {} });
  expect(result).toBe("部分读取尚未完成");
  expect(turns).toBe(6);
  expect(invoke).toHaveBeenCalledTimes(5);
  expect(correction).not.toHaveBeenCalled();
});
it("发现工具后下一轮读取更新后的工具集", async () => {
  let active = ["discover"];
  const supplied: unknown[][] = [];
  let turns = 0;
  await runAssistantLoop({ messages: [], tools: () => active,
    turn: async (_m, tools) => { supplied.push([...tools]); return ++turns === 1 ? {content:"",calls:[{id:"load",name:"load",arguments:"{}"}]} : {content:"完成",calls:[]}; },
    invoke: async () => { active = ["discover", "todo"]; return {}; }, check:async()=>{},status:async()=>{} });
  expect(supplied[0]).toEqual(["discover"]);
  expect(supplied[1]).toEqual(["discover","todo"]);
});
it("真正工具多轮调用，工具结果回传供应商，空规划后仍可交付已有证据", async () => {
  const invoke = vi.fn().mockResolvedValue({ total: 3 });
  const turn = vi
    .fn()
    .mockResolvedValueOnce({
      content: "规划",
      calls: [
        { id: "1", name: "workitem_list", arguments: '{"projectId":"p"}' },
      ],
    })
    .mockResolvedValueOnce({ content: "", calls: [] })
    .mockResolvedValueOnce({ content: "三个", calls: [] });
  const messages: import("../src/server/services/assistant-provider.ts").ProviderMessage[] =
    [];
  const result = await runAssistantLoop({
    messages,
    tools: [{}],
    turn,
    invoke,
    check: async () => {},
    status: async () => {},
  });
  expect(invoke).toHaveBeenCalledWith("workitem_list", { projectId: "p" });
  expect(
    messages.some((m) => m.role === "tool" && m.content?.includes("3")),
  ).toBe(true);
  expect(result).toBe("三个");
  expect(turn.mock.calls.at(-1)?.[1]).toEqual([{}]);
});
it("总调用和轮数有界；畸形参数、空权限不执行工具", async () => {
  const invoke = vi.fn();
  const turn = vi.fn().mockResolvedValue({
    content: "",
    calls: Array.from({ length: 33 }, (_, i) => ({
      id: String(i),
      name: "x",
      arguments: "{}",
    })),
  });
  await expect(
    runAssistantLoop({
      messages: [],
      tools: [{}],
      turn,
      invoke,
      check: async () => {},
      status: async () => {},
    }),
  ).rejects.toMatchObject({ code: "INVALID_MODEL_OUTPUT" });
  expect(invoke).not.toHaveBeenCalled();
});
it.each(["tools", "code"] as const)("%s单轮超16但未耗尽总预算时允许一次拆分纠正，原批不执行也不伪造工具回执", async mode => {
  const received: string[] = [];
  const messages: import("../src/server/services/assistant-provider.ts").ProviderMessage[] = [];
  let turns = 0;
  const answer = await runAssistantLoop({ mode, messages, tools: [{}],
    turn: async () => {
      if (++turns === 1) return { content: "", calls: Array.from({ length: 17 }, (_, index) => ({ id: `discarded-${index}`, name: "read", arguments: '{"id":"discarded"}' })) };
      if (turns === 2) return { content: "", calls: [{ id: "accepted", name: "read", arguments: '{"id":"accepted"}' }] };
      return { content: "已实时核验1项。", calls: [] };
    },
    invoke: async (_name, args) => { received.push(String(args.id)); return { total: 1 }; },
    check: async () => {}, status: async () => {},
  });
  expect(answer).toBe("已实时核验1项。");
  expect(received).toEqual(["accepted"]);
  expect(turns).toBe(3);
  expect(JSON.stringify(messages)).not.toContain("discarded-");
  expect(messages.filter(message => message.role === "tool")).toEqual([{ role: "tool", tool_call_id: "accepted", content: '{"total":1}' }]);
});
it("超大工具批次只纠正一次，重复超限不执行且关闭工具如实回答", async () => {
  let turns = 0, lastTools: unknown[] = [];
  const received: string[] = [];
  const answer = await runAssistantLoop({ messages: [], tools: [{}],
    turn: async (_messages, tools) => {
      lastTools = tools;
      return ++turns <= 2 ? { content: "", calls: Array.from({ length: 17 }, (_, index) => ({ id: String(index), name: "read", arguments: "{}" })) } : { content: "查询未执行，结果未知。", calls: [] };
    }, invoke: async name => { received.push(name); return null; }, check: async () => {}, status: async () => {},
  });
  expect(answer).toBe("查询未执行，结果未知。");
  expect(turns).toBe(3);
  expect(lastTools).toEqual([]);
  expect(received).toEqual([]);
});
it("超大批次纠正不增加六轮规划上限，最后一轮超限直接交付已得证据", async () => {
  const received: string[] = [];
  let turns = 0;
  const answer = await runAssistantLoop({ messages: [], tools: [{}],
    turn: async (_messages, tools) => {
      turns++;
      if (turns <= 5) return { content: "", calls: [{ id: String(turns), name: "read", arguments: "{}" }] };
      if (turns === 6) return { content: "", calls: Array.from({ length: 17 }, (_, index) => ({ id: `discarded-${index}`, name: "read", arguments: "{}" })) };
      expect(tools).toEqual([]);
      return { content: "已核验5项，后续查询未执行。", calls: [] };
    }, invoke: async name => { received.push(name); return { total: 1 }; }, check: async () => {}, status: async () => {},
  });
  expect(answer).toBe("已核验5项，后续查询未执行。");
  expect(received).toHaveLength(5);
  expect(turns).toBe(7);
});
it("批次纠正不放宽32次总调用上限，超额批次不部分执行", async () => {
  let turns = 0;
  const received: string[] = [];
  const answer = await runAssistantLoop({ messages: [], tools: [{}],
    turn: async (_messages, tools) => {
      turns++;
      if (turns <= 2) return { content: "", calls: Array.from({ length: 16 }, (_, index) => ({ id: `${turns}-${index}`, name: "read", arguments: "{}" })) };
      if (turns === 3) return { content: "", calls: [{ id: "excess", name: "excess", arguments: "{}" }] };
      expect(tools).toEqual([]);
      return { content: "已核验32项，其余未知。", calls: [] };
    }, invoke: async name => { received.push(name); return { total: 1 }; }, check: async () => {}, status: async () => {},
  });
  expect(answer).toBe("已核验32项，其余未知。");
  expect(received).toHaveLength(32);
  expect(received).not.toContain("excess");
  expect(turns).toBe(4);
});
it("一轮请求超过预算时不丢已有证据，停止工具并直接进入最终回答", async () => {
  const calls = Array.from({ length: 33 }, (_, i) => ({
    id: String(i),
    name: "x",
    arguments: "{}",
  }));
  const turn = vi
    .fn()
    .mockResolvedValueOnce({ content: "", calls })
    .mockResolvedValueOnce({
      content: "已取得的数据；部分查询尚未完成",
      calls: [],
    });
  const invoke = vi.fn();
  await expect(
    runAssistantLoop({
      messages: [],
      tools: [{}],
      turn,
      invoke,
      check: async () => {},
      status: async () => {},
    }),
  ).resolves.toContain("部分查询尚未完成");
  expect(invoke).not.toHaveBeenCalled();
  expect(turn.mock.calls.at(-1)?.[1]).toEqual([]);
});
it("最终阶段的供应商工具标记不能作为正文交付或执行，只允许一次有计量的正文纠正", async () => {
  const invoke = vi.fn();
  const turn = vi.fn().mockResolvedValueOnce({ content: "", calls: [] })
    .mockResolvedValueOnce({ content: '<tool_call><function=code_execute>private script</function></tool_call>', calls: [] })
    .mockResolvedValueOnce({ content: "本轮查询尚未完成", calls: [] });
  const result = await runAssistantLoop({ mode: "code", messages: [], tools: [], turn, invoke, check: async () => {}, status: async () => {} });
  expect(result).toBe("本轮查询尚未完成");
  expect(result).not.toContain("private script");
  expect(invoke).not.toHaveBeenCalled();
  expect(turn).toHaveBeenCalledTimes(3);
});

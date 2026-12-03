// @vitest-environment node
import { expect, it } from "vitest";
import { assistantResponseCorrection, assistantResponseFailureCorrection, normalizeAssistantResponse } from "../src/server/services/assistant-response.ts";
import { runAssistantLoop } from "../src/server/services/assistant-runtime.ts";

it("纯推理长度失败仅允许已计量且有原预算的一次无工具回答恢复", () => {
  const error = new Error("length", { cause: { code: "TOKEN_LIMIT", emptyFinal: true, usageKnown: true } });
  expect(assistantResponseFailureCorrection(error)).toMatch(/不可再调用工具/u);
  expect(assistantResponseFailureCorrection(error, { corrected: true })).toBeUndefined();
  expect(assistantResponseFailureCorrection(error, { canContinue: false })).toBeUndefined();
  for (const cause of [{ code: "TOKEN_LIMIT", emptyFinal: false, usageKnown: true }, { code: "TOKEN_LIMIT", emptyFinal: true, usageKnown: false }, { code: "TIMEOUT", emptyFinal: true, usageKnown: true }])
    expect(assistantResponseFailureCorrection(new Error("failure", { cause }))).toBeUndefined();
});
it.each(["tools", "code"] as const)("%s规划长度失败在原预算内继续工具阶段，保留已有业务回执", async mode => {
  let turns=0, calls=0;
  const byTurn: unknown[][]=[];
  const answer=await runAssistantLoop({ mode, messages: [], tools: [{}], check: async () => {}, status: async () => {},
    invoke: async () => { calls++; return { total: 9 }; },
    turn: async (_messages, tools) => {
      byTurn.push(tools);turns++;
      if(turns===1)return {content:"",calls:[{id:"read",name:"read",arguments:"{}"}]};
      if(turns===2)throw new Error("length",{cause:{code:"TOKEN_LIMIT",emptyFinal:true,usageKnown:true}});
      return {content:"已核验的业务正文",calls:[]};
    } });
  expect(answer).toBe("已核验的业务正文");expect(calls).toBe(1);expect(byTurn).toEqual([[{}],[{}],[{}]]);
});
it.each(["tools", "code"] as const)("%s首轮长度失败不会把尚未执行的任务降为最终未知，恢复可登记待确认建议", async mode => {
  let turns = 0, prepared = false;
  const messages: import("../src/server/services/assistant-provider.ts").ProviderMessage[] = [];
  const answer = await runAssistantLoop({ mode, messages, tools: [{}], pendingConfirmation: () => prepared,
    check: async () => {}, status: async () => {}, invoke: async () => { prepared = true; return { pending: true }; },
    turn: async (_messages, tools) => {
      if (++turns === 1) throw new Error("length", { cause: { code: "TOKEN_LIMIT", emptyFinal: true, usageKnown: true } });
      expect(tools).toEqual([{}]);
      expect(messages.at(-1)?.content).toMatch(/下一步|下一项/u);
      expect(messages.at(-1)?.content).not.toContain("不可再调用工具");
      return { content: "", calls: [{ id: "prepare", name: "prepare", arguments: "{}" }] };
    } });
  expect(answer).toContain("操作建议已准备"); expect(prepared).toBe(true); expect(turns).toBe(2);
});
it("重复长度失败不能无限追加回答或重复业务调用", async () => {
  let turns=0,calls=0;
  await expect(runAssistantLoop({ messages: [], tools: [{}], check: async () => {}, status: async () => {},
    invoke: async () => {calls++;return {ok:true};},
    turn: async () => {turns++;if(turns===1)return {content:"",calls:[{id:"read",name:"read",arguments:"{}"}]};
      throw new Error("length",{cause:{code:"TOKEN_LIMIT",emptyFinal:true,usageKnown:true}});
    } })).rejects.toMatchObject({cause:{code:"TOKEN_LIMIT"}});
  expect(turns).toBe(3);expect(calls).toBe(1);
});
it("最终回答的纯推理长度失败只使用既有一次无工具纠正", async () => {
  const controller=new AbortController();controller.abort();let turns=0;
  const answer=await runAssistantLoop({ messages: [], tools: [{}], planningSignal:controller.signal, check: async () => {}, status: async () => {}, invoke: async () => {throw Error("不应执行");},
    turn: async (_messages,tools) => {expect(tools).toEqual([]);turns++;if(turns===1)throw new Error("length",{cause:{code:"TOKEN_LIMIT",emptyFinal:true,usageKnown:true}});return {content:"未获取数据，结果未知。",calls:[]};} });
  expect(answer).toBe("未获取数据，结果未知。");expect(turns).toBe(2);
});

it.each(["tools", "code"] as const)("%s非空回复漏掉用户明确要求的末行JSON时，在原额度内纠正", async mode => {
  const messages: import("../src/server/services/assistant-provider.ts").ProviderMessage[] = [];
  let turns = 0;
  const answer = await runAssistantLoop({ mode, messages, request: '查询库存，最后一行输出JSON。', tools: [{}],
    check: async () => {}, status: async () => {}, invoke: async () => ({ total: 9 }),
    turn: async () => {
      if (++turns === 1) return { content: "已核验库存", calls: [] };
      expect(messages.at(-1)?.content).toMatch(/原.*格式/u);
      return { content: '已核验\n{"total":9}', calls: [] };
    } });
  expect(answer).toBe('已核验\n{"total":9}');
  expect(turns).toBe(2);
});
it.each([
  ['最后一行输出JSON。', '已核验'],
  ['Return JSON on the last line.', '{"total":9}\n来源：库存'],
  ['只输出JSON。', '结果：{"total":9}'],
])("明确JSON格式缺失会反馈，且不会补造业务数值（%s）", (request, content) => {
  const correction = assistantResponseCorrection(content, { request });
  expect(correction).toMatch(/原.*格式/u);
  expect(correction).not.toMatch(/total|库存|9/u);
  expect(assistantResponseCorrection(content, { request, corrected: true })).toBeUndefined();
  expect(assistantResponseCorrection(content, { request, canContinue: false })).toBeUndefined();
});
it.each([
  ['最后一行输出JSON。', '数据未知\n{"count":null}'],
  ['只输出JSON。', '{\n"count":null\n}'],
  ['介绍JSON是什么', 'JSON是一种数据格式'],
  ['正常查询库存', '库存已核验'],
])("遵循格式或未明确要求时不额外请求模型（%s）", (request, content) => {
  expect(assistantResponseCorrection(content, { request })).toBeUndefined();
});
it("最终阶段反复违反明确格式时不能保存为成功答复", async () => {
  let turns = 0;
  await expect(runAssistantLoop({ messages: [], request: '只输出JSON。', tools: [], check: async () => {}, status: async () => {}, invoke: async () => null,
    turn: async () => { turns++; return { content: '已经完成', calls: [] }; } })).rejects.toMatchObject({ code: "INVALID_MODEL_OUTPUT" });
  expect(turns).toBe(3);
});

it.each(["", " \n\t"])("空正文返回通用纠正，不能代替模型生成业务答案（%j）", content => {
  const correction = assistantResponseCorrection(content)!;
  expect(correction).toMatch(/原.*预算/u);
  expect(correction).toMatch(/原.*格式/u);
  expect(correction).toMatch(/不能.*推理/u);
  expect(correction).not.toMatch(/coveredCases|affectedTasks|testCase|3\/1/u);
});
it.each(["有业务依据的正文", '{"total":0}', "数据尚未核验"])("已有可见正文不触发空回复纠正（%s）", content => {
  expect(assistantResponseCorrection(content)).toBeUndefined();
});
it.each([{ corrected: true }, { canContinue: false }, { corrected: true, canContinue: false }])("已纠正或原轮次已满不再追加恢复（%j）", options => {
  expect(assistantResponseCorrection("", options)).toBeUndefined();
});
it.each(["tools", "code"] as const)("%s空回复纠正共用一次额度和原六轮，不能替换答案", async mode => {
  let turns = 0, calls = 0;
  const messages: import("../src/server/services/assistant-provider.ts").ProviderMessage[] = [];
  const answer = await runAssistantLoop({ mode, messages, tools: [{}], check: async () => {}, status: async () => {},
    turn: async () => {
      turns++;
      if (turns === 1) return { content: "", calls: [{ id: "read", name: "read", arguments: "{}" }] };
      if (turns === 2) return { content: "", calls: [] };
      expect(messages.some(message => message.content === assistantResponseCorrection(""))).toBe(true);
      return { content: "未查部分仍未知", calls: [] };
    }, invoke: async () => { calls++; return { total: 9 }; } });
  expect(answer).toBe("未查部分仍未知");
  expect(turns).toBe(3);
  expect(calls).toBe(1);
});

it.each(["tools", "code"] as const)("%s末尾完整JSON的多行和Markdown包装无损规范化，不重抽模型或改值", async mode => {
  let turns = 0;
  const result = await runAssistantLoop({ mode, messages: [], request: "最后一行输出JSON。", tools: [], check: async () => {}, status: async () => {}, invoke: async () => null,
    turn: async () => { turns++; return { content: '已核验，未知项保留。\n```json\n{\n  "count": null,\n  "linked": false,\n  "identity": 9007199254740993,\n  "note": "a b"\n}\n```', calls: [] }; } });
  expect(result).toBe('已核验，未知项保留。\n{"count":null,"linked":false,"identity":9007199254740993,"note":"a b"}');
  expect(turns).toBe(1);
});

it.each([
  ['最后一行输出JSON。', '来源\n{\n "count": null,\n "note": "a \\"b\\" c"\n}', '来源\n{"count":null,"note":"a \\"b\\" c"}'],
  ['只输出JSON。', '```json\n{"unknown":null}\n```', '{"unknown":null}'],
  ['只输出JSON。', '额外正文\n```json\n{"unknown":null}\n```', null],
  ['最后一行输出JSON。', '```javascript\n({count:1})\n```', null],
  ['最后一行输出JSON。', '{"count":1}\n来源：未满足末行', null],
  ['正常回答即可', '```json\n{"count":1}\n```', null],
])("仅规范化明确格式下完整JSON，非法或含尾随正文保持原样：%s", (request, content, expected) => {
  expect(normalizeAssistantResponse(content, request)).toBe(expected ?? content);
});

// @vitest-environment node
import { describe, expect, it } from "vitest";
import { CODE_GUEST_API_GUIDE } from "../src/server/application/code-mode/guide.ts";
import { runCodeSandbox } from "../src/server/application/code-mode/sandbox.ts";
import { DomainError } from "../src/shared/errors.ts";
import { CodeModeError } from "../src/server/application/code-mode/limits.ts";
import { safeCodeError } from "../src/server/application/code-mode/context.ts";

const host = { input: null, call: async () => null, propose: async () => ({ stepId: "step-1" }) };
describe("Code Mode sandbox", () => {
  const caseSchema = { type: "object", properties: {
    revision: { $ref: "#/$defs/revision" }, optionalNote: { type: "string" },
  }, required: ["revision"], additionalProperties: false, $defs: {
    revision: { type: "object", properties: { requirements: { type: "array", items: { type: "object", properties: { workItemId: { type: "string" } }, additionalProperties: false } } }, required: ["requirements"], additionalProperties: false },
  } };
  const caseRead = { ...host, ...{ readSchema: () => caseSchema }, call: async () => ({ revision: { requirements: [{ workItemId: "requirement" }] } }) };
  it.each([
    { references: [["other"], []], want: 0 },
    { references: [["other", "requirement"], ["other"]], want: 1 },
    { references: [["requirement"], ["requirement"], ["other"]], want: 2 },
    { references: [["requirement", "requirement"], [], ["other"]], want: 1 },
    { references: [], want: 0 },
  ])("公开覆盖计算示例按每份用例判断关联，不按引用并集或引用条数计算：$references", async ({ references, want }) => {
    const expression = CODE_GUEST_API_GUIDE.match(/覆盖计数表达式：([^；]+)；/u)?.[1];
    expect(expression, "公开契约需提供按每份用例计算覆盖的表达式").toBeTypeOf("string");
    const cases = references.map(ids => ({ revision: { requirements: ids.map(workItemId => ({ workItemId })) } }));
    const reply = await runCodeSandbox({ ...host, input: { workItemId: "requirement", caseIds: cases.map((_, index) => String(index)) },
      readSchema: () => caseSchema,
      call: async (_name, args) => cases[Number(args.caseId)],
      code: 'const cases=await Promise.all(input.caseIds.map(caseId=>api.call("testCase.get",{caseId})));return ' + expression + ';',
    });
    expect(reply.result).toBe(want);
  });

  it.each([
    'return (row.unlistedRevision?.requirements || []).length;',
    'return (row.revision.unlistedRequirements ?? []).length;',
    'return row.revision.requirements.filter(ref=>ref.unlistedId === "requirement").length;',
    'const {unlistedRevision} = row; return (unlistedRevision?.requirements ?? []).length;',
  ])("输出契约未声明字段不能经可选链、兜底或过滤变成虚假零：%s", async expression => {
    await expect(runCodeSandbox({ ...caseRead, code: 'const row=await api.call("case",{});' + expression })).rejects.toMatchObject({ code: "SANDBOX_SCHEMA_FIELD_ERROR", message: "SANDBOX_SCHEMA_FIELD_ERROR" });
  });
  it("字段错误按当前契约返回准确对象路径与可用字段，不回显错误属性和业务值", async () => {
    const error = await runCodeSandbox({ ...caseRead, code: 'const row=await api.call("case",{});return row.revision.requirements[0].privateMistypedSecret;' }).catch(error => error);
    expect(safeCodeError(error)).toMatchObject({ code: "SANDBOX_SCHEMA_FIELD_ERROR", schemaIssue: {
      toolName: "case", locations: [{ path: ["revision", "requirements", "*"], fields: ["workItemId"], complete: true }],
    } });
    expect(JSON.stringify(safeCodeError(error))).not.toContain("privateMistypedSecret");
    expect(JSON.stringify(safeCodeError(error))).not.toContain('"requirement"');
  });
  it("伪造字段错误引用不能反射脚本文本或任意Schema路径", async () => {
    const error = await runCodeSandbox({ ...caseRead, code: 'await api.call("case",{});throw Object.assign(new Error("private"),{code:"SANDBOX_SCHEMA_FIELD_ERROR",schemaIssueRef:{readId:999,nodes:[999],text:"private"}});' }).catch(error => error);
    expect(safeCodeError(error)).toHaveProperty("code", "SANDBOX_SCHEMA_FIELD_ERROR");
    expect(safeCodeError(error)).not.toHaveProperty("schemaIssue");
    expect(JSON.stringify(safeCodeError(error))).not.toContain("private");
  });
  it("契约字段、声明但省略的可选字段和JSON复制仍保持正常业务语义", async () => {
    const reply = await runCodeSandbox({ ...caseRead, code: 'const row=await api.call("case",{});return {count:row.revision.requirements.filter(ref=>ref.workItemId==="requirement").length,note:row.optionalNote??null,copy:JSON.parse(JSON.stringify(row)),spread:{...row},entries:Object.keys(row)};' });
    expect(reply.result).toEqual({ count: 1, note: null, copy: { revision: { requirements: [{ workItemId: "requirement" }] } }, spread: { revision: { requirements: [{ workItemId: "requirement" }] } }, entries: ["revision"] });
  });
  const lockedReads = [
    'Object.freeze(row);',
    'Object.freeze(row.revision.requirements);',
    'Object.defineProperty(row,"revision",{writable:false,configurable:false});',
    'Object.defineProperty(row,"revision",{...Object.getOwnPropertyDescriptor(row,"revision"),writable:false,configurable:false});',
  ];
  it.each(lockedReads)("冻结或锁定数据属性后合法嵌套JSON保持可读和对象身份：%s", async lock => {
    const reply = await runCodeSandbox({ ...caseRead, code: 'const row=await api.call("case",{});' + lock + 'return {count:row.revision.requirements.length,same:row.revision===row.revision,copy:JSON.parse(JSON.stringify(row))};' });
    expect(reply.result).toEqual({ count: 1, same: true, copy: { revision: { requirements: [{ workItemId: "requirement" }] } } });
  });
  it.each(lockedReads)("冻结或锁定数据属性后仍诊断未声明的嵌套字段：%s", async lock => {
    await expect(runCodeSandbox({ ...caseRead, code: 'const row=await api.call("case",{});' + lock + 'return row.revision.requirements[0].unlistedId??0;' })).rejects.toHaveProperty("code", "SANDBOX_SCHEMA_FIELD_ERROR");
  });
  it("脚本用新对象替换并锁定属性时保留显式数据值身份", async () => {
    const reply = await runCodeSandbox({ ...caseRead, code: 'const row=await api.call("case",{});const revision={requirements:[{workItemId:"replacement"}]};Object.defineProperty(row,"revision",{value:revision,writable:false,configurable:false});return {same:row.revision===revision,count:row.revision.requirements.length};' });
    expect(reply.result).toEqual({ same: true, count: 1 });
  });
  it("开放字典允许动态与不存在的键，字典中声明的闭合对象仍受保护", async () => {
    const options = { ...host, ...{ readSchema: () => ({ type: "object", additionalProperties: caseSchema }) }, call: async () => ({ one: { revision: { requirements: [] } } }) };
    expect((await runCodeSandbox({ ...options, code: 'const rows=await api.call("dictionary",{});return {missing:rows.missing??null,count:rows.one.revision.requirements.length};' })).result).toEqual({ missing: null, count: 0 });
    await expect(runCodeSandbox({ ...options, code: 'const rows=await api.call("dictionary",{});return rows.one.unlistedRevision?.requirements?.length??0;' })).rejects.toHaveProperty("code", "SANDBOX_SCHEMA_FIELD_ERROR");
  });
  it("可空联合、组合、转义指针与递归对象保持字段读取和对象身份", async () => {
    const schema = { anyOf: [{ type: "null" }, { $ref: "#/$defs/a~1b" }], $defs: {
      "a/b": { allOf: [{ type: "object", properties: { name: { type: "string" }, next: { anyOf: [{ type: "null" }, { $ref: "#/$defs/a~1b" }] } }, additionalProperties: false }] },
    } };
    const options = { ...host, ...{ readSchema: () => schema }, call: async () => ({ name: "first", next: { name: "second", next: null } }) };
    expect((await runCodeSandbox({ ...options, code: 'const row=await api.call("nodes",{});return {names:[row.name,row.next.name],same:row.next===row.next,end:row.next.next};' })).result).toEqual({ names: ["first", "second"], same: true, end: null });
    await expect(runCodeSandbox({ ...options, code: 'const row=await api.call("nodes",{});return row.next.unlisted??0;' })).rejects.toHaveProperty("code", "SANDBOX_SCHEMA_FIELD_ERROR");
  });
  it("字段诊断不回显业务值，捕获后可按原契约恢复读取", async () => {
    const reply = await runCodeSandbox({ ...caseRead, code: 'const row=await api.call("case",{});try{return row.secretMistypedValue??0;}catch(error){return {code:error.code,message:error.message,count:row.revision.requirements.length};}' });
    expect(reply.result).toEqual({ code: "SANDBOX_SCHEMA_FIELD_ERROR", message: "SANDBOX_SCHEMA_FIELD_ERROR", count: 1 });
    const safe = safeCodeError(new CodeModeError("SANDBOX_SCHEMA_FIELD_ERROR"), "execute");
    expect(safe.message).toMatch(/outputSchema/u);
    expect(safe.message).not.toContain("secretMistypedValue");
  });
  it.each([
    ["return {privateKey: undefined};", "undefined", [0]],
    ["return {privateKey: [1, NaN]};", "non_finite", [0, 1]],
    ["return {privateKey: Promise.resolve(1)};", "non_plain_object", [0]],
    ["return {privateKey: () => 1};", "function", [0]],
  ] as const)("结果序列化保留有界类型和位置诊断，不回显字段名和值：%s", async (code, reason, path) => {
    const error = await runCodeSandbox({ ...host, code }).then(() => { throw Error("expected failure"); }, error => error);
    expect(error).toMatchObject({ code: "INVALID_JSON", phase: "result", jsonIssue: { reason, path } });
    const safe = safeCodeError(error, "execute");
    expect(safe).toHaveProperty("jsonIssue", { reason, path });
    expect(JSON.stringify(safe)).not.toContain("privateKey");
  });
  it.each([
    'throw Object.assign(new Error("private"),{code:"INVALID_JSON"});',
    'throw Object.assign(new Error("private"),{code:"INVALID_JSON",jsonIssue:{reason:"private",path:[0]}});',
    'throw Object.assign(new Error("private"),{code:"INVALID_JSON",jsonIssue:{reason:"undefined",path:Array(33).fill(0)}});',
    'throw Object.assign(new Error("private"),{code:"INVALID_JSON",jsonIssue:{reason:"undefined",path:[-1]}});',
  ])("缺失或伪造的诊断只保留原错误，不引入任意文本与无界元数据：%s", async code => {
    const error = await runCodeSandbox({ ...host, code }).then(() => { throw Error("expected failure"); }, error => error);
    expect(error).toHaveProperty("code", "INVALID_JSON");
    expect(safeCodeError(error)).not.toHaveProperty("jsonIssue");
    expect(JSON.stringify(safeCodeError(error))).not.toContain("private");
  });
  it("字段形状元数据也受原宿主响应字节上限约束", async () => {
    await expect(runCodeSandbox({ ...host, ...{ readSchema: () => ({ type: "object", properties: { ["field".repeat(60000)]: { type: "string" } }, additionalProperties: false }) },
      code: 'return await api.call("large-contract",{});' })).rejects.toHaveProperty("code", "OUTPUT_LIMIT_EXCEEDED");
  });
  it("未传input时字段读取失败给出显式输入恢复指引，补传原值后完成真实读取", async () => {
    let calls = 0;
    const code = 'const { projectId } = input; return await api.call("items", {projectId});';
    const call = async (_name: string, args: Record<string, unknown>) => {
      calls++;
      expect(args).toEqual({ projectId: "project-with-private-value" });
      return { total: 2 };
    };
    const error = await runCodeSandbox({ code, call, propose: host.propose }).then(() => { throw Error("expected failure"); }, error => error);
    expect(error).toMatchObject({ code: "SANDBOX_TYPE_ERROR" });
    expect(calls).toBe(0);
    const safe = safeCodeError(error, "execute");
    expect(safe.message).toMatch(/input/u);
    expect(safe.message).toMatch(/null/u);
    expect(safe.message).not.toContain("project-with-private-value");
    expect(await runCodeSandbox({ code, call, propose: host.propose, input: { projectId: "project-with-private-value" } })).toEqual({ result: { total: 2 } });
    expect(calls).toBe(1);
  });
  it("await读取后在沙箱过滤聚合", async () => {
    const reply = await runCodeSandbox({ ...host,
      code: 'const rows = await api.call("items", {}); return rows.filter(r => r.done).length;',
      call: async (name, args) => {
        expect(name).toBe("items"); expect(args).toEqual({});
        return [{ done: true }, { done: false }, { done: true }];
      },
    });
    expect(reply.result).toBe(2);
  });
  it("不提供宿主对象或网络", async () => {
    const reply = await runCodeSandbox({ ...host,
      code: 'return [typeof process, typeof require, typeof fetch, typeof Worker, typeof WebAssembly];',
    });
    expect(reply.result).toEqual(["undefined", "undefined", "undefined", "undefined", "undefined"]);
  });
  it("显式输入与提案句柄通过JSON桥传递", async () => {
    const reply = await runCodeSandbox({ ...host, input: { title: "子任务" },
      code: 'const action = await api.propose("workitem.create", {title: input.title}); return api.ref(action, ["id"]);',
      propose: async (name, args) => {
        expect(name).toBe("workitem.create"); expect(args).toEqual({ title: "子任务" });
        return { stepId: "step-1" };
      },
    });
    expect(reply.result).toEqual({ $codeRef: { stepId: "step-1", path: ["id"] } });
  });
  it("业务错误可以捕获，但不泄漏宿主异常", async () => {
    const reply = await runCodeSandbox({ ...host,
      code: 'try { await api.call("items", {}); } catch(e) { return {code:e.code,message:e.message}; }',
      call: async () => { throw Error("secret-from-host"); },
    });
    expect(reply.result).toEqual({ code: "HOST_CALL_FAILED", message: "业务调用失败" });
  });
  it.each([new DomainError("VALIDATION", "secret parameter"), new DomainError("FORBIDDEN", "secret policy"), new CodeModeError("CONTRACT_REQUIRED", "secret contract")])("保留受信业务错误码而不暴露宿主消息：$code", async error => {
    const call = async () => { throw error; };
    const caught = await runCodeSandbox({ ...host, call, code: 'try { await api.call("items", {}); } catch(e) { return {code:e.code,message:e.message}; }' });
    expect(caught.result).toEqual({ code: error.code, message: "业务调用失败" });
    await expect(runCodeSandbox({ ...host, call, code: 'return await api.call("items", {});' })).rejects.toMatchObject({ code: error.code, message: error.code });
  });
  it("脚本语法、字段类型和未知变量返回可区分的安全错误类别", async () => {
    for (const [code, category] of [
      ["const = secretSource;", "SANDBOX_SYNTAX_ERROR"],
      ["return null.secretField;", "SANDBOX_TYPE_ERROR"],
      ["return secretVariable;", "SANDBOX_REFERENCE_ERROR"],
    ]) {
      await expect(runCodeSandbox({ ...host, code })).rejects.toMatchObject({ code: category, message: category });
    }
    await expect(runCodeSandbox({ ...host, code: 'throw new Error("secret business data");' })).rejects.toMatchObject({ code: "SANDBOX_EXECUTION_FAILED", message: "SANDBOX_EXECUTION_FAILED" });
  });
  it("无限循环由执行预算终止", async () => {
    await expect(runCodeSandbox({ ...host, code: "while(true) {}", executionMs: 40 })).rejects.toMatchObject({ code: "SANDBOX_TIMEOUT" });
  });
  it("无限微任务也受执行预算限制", async () => {
    await expect(runCodeSandbox({ ...host, code: "while(true) { await Promise.resolve(); }", executionMs: 40 })).rejects.toMatchObject({ code: "SANDBOX_TIMEOUT" });
  });
  it("挂起Promise受墙钟约束", async () => {
    await expect(runCodeSandbox({ ...host, code: "await new Promise(()=>{}); return null;", wallMs: 400 })).rejects.toMatchObject({ code: "SANDBOX_TIMEOUT" });
  });
  it("取消后不处理迟到响应并启动下一调用", async () => {
    const controller = new AbortController();
    let calls = 0;
    const running = runCodeSandbox({ ...host, signal: controller.signal,
      code: 'await api.call("first", {}); await api.call("second", {}); return true;',
      call: async () => { calls++; controller.abort(); return true; },
    });
    await expect(running).rejects.toMatchObject({ code: "CANCELLED" });
    expect(calls).toBe(1);
  });
  it("最终JSON超限明确失败", async () => {
    await expect(runCodeSandbox({ ...host, code: 'return "中".repeat(22000);' })).rejects.toMatchObject({ code: "OUTPUT_LIMIT_EXCEEDED" });
  });
  it("非JSON结果不静默变成null", async () => {
    await expect(runCodeSandbox({ ...host, code: "return {value:NaN};" })).rejects.toMatchObject({ code: "INVALID_JSON", phase: "result" });
    await expect(runCodeSandbox({ ...host, code: 'await api.call("items",{projectId:undefined}); return true;' })).rejects.toMatchObject({ code: "INVALID_JSON", phase: "parameters" });
  });
  it("只定义函数而未执行并返回时给出缺少顶层return的明确错误，不调用业务", async () => {
    let calls = 0;
    await expect(runCodeSandbox({ ...host, code: 'async function main(){ return await api.call("items",{}); }', call: async () => { calls++; return true; } })).rejects.toMatchObject({ code: "SANDBOX_MISSING_RETURN", phase: "result" });
    expect(calls).toBe(0);
    expect((await runCodeSandbox({ ...host, code: 'async function main(){ return await api.call("items",{}); } return await main();', call: async () => true })).result).toBe(true);
  });
  it("限制只读并发，第五个请求不进入宿主", async () => {
    let active = 0, maximum = 0;
    await expect(runCodeSandbox({ ...host,
      code: 'return await Promise.all(Array.from({length:5},()=>api.call("items",{})));',
      call: async () => { active++; maximum = Math.max(maximum, active); await new Promise(r=>setTimeout(r,100)); active--; return null; },
    })).rejects.toMatchObject({ code: "CAPACITY_EXCEEDED" });
    expect(maximum).toBeLessThanOrEqual(4);
  });
  it("QuickJS堆超限不会拖垮宿主", async () => {
    await expect(runCodeSandbox({ ...host,
      code: 'const rows=[]; while(true) rows.push(new Array(100000).fill("x"));',
    })).rejects.toMatchObject({ code: "SANDBOX_MEMORY_EXCEEDED" });
  });
  it("独立限制读取尝试与提案次数", async () => {
    await expect(runCodeSandbox({ ...host, code: 'for(let i=0;i<33;i++) await api.call("items",{}); return true;' })).rejects.toMatchObject({ code: "CALL_BUDGET_EXCEEDED" });
    await expect(runCodeSandbox({ ...host, code: 'for(let i=0;i<11;i++) await api.propose("write",{}); return true;' })).rejects.toMatchObject({ code: "PLAN_LIMIT_EXCEEDED" });
  });
});

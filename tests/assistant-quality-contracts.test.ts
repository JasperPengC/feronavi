// @vitest-environment node
import { expect, it, vi } from "vitest";
vi.mock("../src/db/index.ts", () => ({ db: {}, sql: {} }));
import { ALL_TOOLS } from "../src/server/application/capabilities/tools.ts";
import { assistantRegistry, ASSISTANT_INITIAL_TOOLS as ASSISTANT_BASE_TOOLS } from "../src/server/services/assistant-tool-catalogue.ts";
import { AssistantModelTools } from "../src/server/services/assistant-model-tools.ts";
import { codeReadOutputSchema } from "../src/server/application/code-mode/read-output.ts";
import { codeToolExclusion } from "../src/server/application/code-mode/catalogue.ts";
import { searchCodeTools } from "../src/server/application/code-mode/catalogue.ts";
import { AjvJsonSchemaValidator } from "@modelcontextprotocol/sdk/validation/ajv";
import { runCodeSandbox } from "../src/server/application/code-mode/sandbox.ts";

it("子项契约按实际返回字段生成，缺失父项字段不能在比较中静默变为false", async () => {
  const tools = await assistantRegistry();
  const tool = tools.find(tool => tool.name === "workitem.children")!;
  const schema = codeReadOutputSchema(tool);
  const options = { call: async () => ({ parent: { id: "parent", key: "T1", title: "parent" }, children: [{ id: "child", key: "T2", title: "child", type: "SUBTASK" }] }), propose: async () => ({}), readSchema: () => schema };
  await expect(runCodeSandbox({ ...options, input: { id: "parent" }, code: 'const row=await api.call("workitem.children",{});return row.children.some(child=>child.parentId===input.id);' })).rejects.toHaveProperty("code", "SANDBOX_SCHEMA_FIELD_ERROR");
  expect((await runCodeSandbox({ ...options, input: { id: "child" }, code: 'const row=await api.call("workitem.children",{});return row.children.some(child=>child.id===input.id);' })).result).toBe(true);
});
it("普通模式复用共享能力检索预装少量当前契约，创建和质量读取无需先让模型猜流程", async () => {
  const registry = await assistantRegistry();
  const model = new AssistantModelTools(registry, ASSISTANT_BASE_TOOLS, true);
  await model.prepare("创建父子任务，父任务TASK，子任务SUBTASK");
  expect(model.has("propose_workitem_create")).toBe(true);
  expect(model.definitions().length).toBeLessThanOrEqual(11);
  await model.prepare("requirementChange.context 需求影响 测试用例覆盖");
  expect(model.has("requirementChange_context")).toBe(true);
  expect(model.has("propose_workitem_create")).toBe(false);
  const readOnly = new AssistantModelTools(registry, ASSISTANT_BASE_TOOLS, false);
  await readOnly.prepare("创建父子任务");
  expect(readOnly.definitions().some(t => t.function.name.startsWith("propose_"))).toBe(false);
});
it("首轮只注入常用读取契约，流程与精确装载都不回灌整个能力目录", async () => {
  const registry = await assistantRegistry();
  const model = new AssistantModelTools(registry, ASSISTANT_BASE_TOOLS, true);
  const initial = model.definitions();
  expect(initial).toHaveLength(8);
  expect(initial.some(t => t.function.name.startsWith("propose_"))).toBe(false);
  expect(Buffer.byteLength(JSON.stringify(initial))).toBeLessThan(16384);
  model.load("delivery");
  expect(model.definitions().length).toBeLessThanOrEqual(16);
  model.load(undefined, ["testPlan.report", "testRun.get"]);
  expect(model.definitions()).toHaveLength(10);
});
it("报告与执行详情共享缺陷工作项身份，发现契约明确重复引用和执行尝试范围", async () => {
  const tools = await assistantRegistry();
  const found = await searchCodeTools({ tools, canDiscover: async () => true }, { names: ["testPlan.report", "testRun.get"] });
  type Schema = { description?: string; $ref?: string; properties?: Record<string, Schema>; items?: Schema; $defs?: Record<string, Schema> };
  for (const contract of found.contracts) {
    const schema = contract.outputSchema as Schema;
    const resolve = (value: Schema): Schema => value.$ref ? schema.$defs![value.$ref.slice(8)]! : value;
    const run = contract.name === "testRun.get" ? schema : resolve(schema.properties!.cases!.items!).properties!.runs!;
    const detail = contract.name === "testRun.get" ? run : resolve(run.items!);
    const defects = detail.properties!.defects!;
    expect(defects.description, contract.name).toMatch(/按id去重/u);
    const ref = resolve(defects.items!);
    expect(ref.properties!.id!.description, contract.name).toMatch(/缺陷工作项ID/u);
    expect(ref.properties!.inherited!.description, contract.name).toMatch(/同一缺陷/u);
    if (contract.name === "testPlan.report") {
      expect(run.description).toMatch(/执行尝试/u);
      expect(run.description).toMatch(/最后一项/u);
    }
  }
  const model = new AssistantModelTools(tools, ASSISTANT_BASE_TOOLS, false);
  model.load(undefined, ["testPlan.report", "testRun.get"]);
  const definitions = model.definitions();
  for (const name of ["testPlan_report", "testRun_get"]) {
    expect(definitions.find(tool => tool.function.name === name)!.function.description).toMatch(/同一.*缺陷/u);
  }
});
it("发现契约保留领域字段的来源与目标语义，避免把受影响对象当成源需求", async () => {
  const tools = await assistantRegistry();
  const found = await searchCodeTools({ tools, canDiscover: async () => true }, { names: ["requirementChange.context"] });
  const schema = found.contracts[0]!.outputSchema as {
    properties: { workItemId: { description?: string }; impacts: { description?: string; items: { $ref: string } } };
    $defs: Record<string, { properties: { targetId: { description?: string } } }>;
  };
  expect(schema.properties.workItemId.description).toBe("本次查询的源需求ID；impacts已经限定为该需求的当前影响集合。");
  expect(schema.properties.impacts.description).toBe("属于源需求的异构影响集合，按kind区分对象类型；统计WORK_ITEM数量时仅按kind筛选。");
  const item = schema.$defs[schema.properties.impacts.items.$ref.slice(8)]!;
  expect(item.properties.targetId.description).toBe("由kind指定类型的受影响对象ID；WORK_ITEM时为关联工作项ID，不是源需求ID。");
});
it("两种助手模式能读取设计要求的需求影响、用例覆盖与执行报告，保留项目或工作项必填范围", async () => {
  const names = ["requirementChange.context", "testCase.list", "testCase.get", "testPlan.list", "testPlan.report", "testRun.get"];
  const registry = await assistantRegistry();
  const model = new AssistantModelTools(registry, ASSISTANT_BASE_TOOLS, false);
  model.load(undefined, names);
  const definitions = model.definitions();
  for (const name of names) {
    const tool = registry.find(tool => tool.name === name);
    expect(tool?.kind, name).toBe("read");
    expect(definitions.find(tool => tool.function.name === name.replaceAll(".", "_")), name).toBeDefined();
    const original = ALL_TOOLS.find(tool => tool.name === name)!;
    expect(original.inputSchema.required?.some(key => ["projectId", "workItemId"].includes(String(key))), name).toBe(true);
  }
  expect(definitions.length).toBeLessThanOrEqual(128);
});
it("每项真实Code读取契约都能解析引用并编译，不用宽泛信封掩盖缺失定义", () => {
  const validator = new AjvJsonSchemaValidator();
  for (const tool of ALL_TOOLS.filter(tool => tool.kind === "read" && !codeToolExclusion(tool))) {
    expect(() => validator.getValidator(codeReadOutputSchema(tool)), tool.name).not.toThrow();
  }
});
it("中文需求影响和测试覆盖问题能发现真实读取能力，不要求先猜英文工具名", async () => {
  const tools = (await assistantRegistry()).filter(tool => tool.kind === "read");
  const found = await searchCodeTools({ tools, canDiscover: async () => true }, { query: "需求影响 测试覆盖" });
  expect(found.candidates.map(tool => tool.name)).toContain("requirementChange.context");
  expect(found.candidates.map(tool => tool.name)).toContain("testCase.get");
});
it("输出字段路径不把当前覆盖读取误判为历史版本，通用方法词不引入其它领域契约", async () => {
  const tools = (await assistantRegistry()).filter(tool => tool.kind === "read");
  const found = await searchCodeTools({ tools, canDiscover: async () => true }, {
    query: "requirementChange.context 需求影响 用例 revision.requirements",
  });
  const names = found.contracts.map(tool => tool.name);
  expect(names).toContain("requirementChange.context");
  expect(names).toContain("testCase.get");
  expect(names).not.toContain("testCase.getRevision");
  expect(names).not.toContain("project.context");
});
it("明确指定历史版本能力时仍提供对应精确契约", async () => {
  const tools = (await assistantRegistry()).filter(tool => tool.kind === "read");
  const found = await searchCodeTools({ tools, canDiscover: async () => true }, { query: "testCase.getRevision 历史版本" });
  expect(found.contracts.map(tool => tool.name)).toEqual(["testCase.getRevision"]);
});
it.each([
  "testCase get revision requirements requirementId",
  "testCase get current version revisionId",
])("完整读取操作优先于方法名中偶然匹配的子词：%s", async query => {
  const tools = (await assistantRegistry()).filter(tool => tool.kind === "read");
  const found = await searchCodeTools({ tools, canDiscover: async () => true }, { query });
  expect(found.contracts.map(tool => tool.name)).toEqual(["testCase.get"]);
});
it("工具名中的context不构成其它领域的显式意图", async () => {
  const tools = (await assistantRegistry()).filter(tool => tool.kind === "read");
  const found = await searchCodeTools({ tools, canDiscover: async () => true }, { query: "requirementChange.context 需求影响" });
  expect(found.contracts.map(tool => tool.name)).toEqual(["requirementChange.context"]);
});

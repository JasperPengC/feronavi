// @vitest-environment node
import { expect, it } from "vitest";
import { AssistantModelTools, assistantInputSchema } from "../src/server/services/assistant-model-tools.ts";
import type { ToolDef } from "../src/server/application/capabilities/tools.ts";
const tool = (name: string, kind: "read" | "write" = "read"): ToolDef => ({ name, kind, description: name, inputSchema: { type: "object", properties: {}, additionalProperties: false }, handler: async () => ({}) });
it("按原问题预取的契约在补装元数据或切换流程时保留，其它临时装载不累积", async () => {
  const tools = new AssistantModelTools([tool("workitem.create", "write"), tool("meta.workflow"), tool("testPlan.report")], new Set(), true);
  await tools.prepare("workitem.create");
  expect(tools.has("propose_workitem_create")).toBe(true);
  tools.load(undefined, ["meta.workflow"]);
  expect(tools.has("propose_workitem_create")).toBe(true);
  expect(tools.has("meta_workflow")).toBe(true);
  tools.load(undefined, ["testPlan.report"]);
  expect(tools.has("propose_workitem_create")).toBe(true);
  expect(tools.has("meta_workflow")).toBe(false);
  expect(tools.has("testPlan_report")).toBe(true);
});
it("装载混合未知别名仍原子拒绝，安全反馈带当前精确能力且不反射任意输入", () => {
  const tools = new AssistantModelTools([tool("workitem.create", "write"), tool("workitem.get")], new Set(), true);
  tools.load(undefined, ["workitem.create"]);
  const result = tools.loadForModel(undefined, ["workitem.create", "private-arbitrary-name"]);
  expect(result).toMatchObject({ error: { code: "VALIDATION" }, loaded: [{ name: "workitem.create", modelName: "propose_workitem_create" }] });
  expect(JSON.stringify(result)).not.toContain("private-arbitrary-name");
  expect(tools.has("propose_workitem_create")).toBe(true);
  expect(tools.has("workitem_get")).toBe(false);
});
it("精确装载同时接受当前目录业务名和模型别名，返回下一步可直接调用的函数", () => {
  const tools = new AssistantModelTools([tool("workitem.get"), tool("workitem.children"), tool("workitem.create", "write")], new Set(["workitem.get"]), true);
  const result = tools.load(undefined, ["propose_workitem_create", "workitem_get", "workitem.children"]);
  expect(tools.has("propose_workitem_create")).toBe(true);
  expect(result.loaded.map(tool => tool.modelName)).toEqual(["workitem_get", "workitem_children", "propose_workitem_create"]);
  expect(result.nextStep).toMatch(/直接调用|已可调用/u);
  expect(result.changed).toBe(true);
  expect(tools.load(undefined, ["workitem.create", "workitem.get", "workitem_children"]).changed).toBe(false);
});
it("别名必须精确唯一且当前会话允许；混合未知名称整批拒绝，不能部分切换", () => {
  const tools = new AssistantModelTools([tool("workitem.get"), tool("workitem.create", "write"), tool("a.b_c"), tool("a_b.c")], new Set(["workitem.get"]), true);
  const before = tools.definitions();
  for (const names of [["propose_workitem_create", "unknown"], ["a_b_c"], ["propose__workitem_create"]]) expect(() => tools.load(undefined, names)).toThrow();
  expect(tools.definitions()).toEqual(before);
  const readOnly = new AssistantModelTools([tool("workitem.create", "write")], new Set(), false);
  expect(() => readOnly.load(undefined, ["propose_workitem_create"])).toThrow();
});
it("装载流程不附带同前缀的无关工具；精确工具装载可覆盖没有流程的能力", () => {
  const tools = new AssistantModelTools([tool("project.get"), tool("workitem.get"), tool("workitem.create", "write"), tool("workitem.delete", "write"), tool("testPlan.report")], new Set(["project.get"]), true);
  tools.load("delivery");
  expect(tools.has("propose_workitem_create")).toBe(true);
  expect(tools.has("propose_workitem_delete")).toBe(false);
  tools.load(undefined, ["testPlan.report"]);
  expect(tools.has("testPlan_report")).toBe(true);
  expect(tools.has("propose_workitem_create")).toBe(false);
  expect(tools.has("project_get")).toBe(true);
  expect(tools.discover("testPlan").tools.map(t => t.name)).toEqual(["testPlan.report"]);
  expect(() => tools.load(undefined, ["missing.tool"])).toThrow();
  expect(tools.has("testPlan_report")).toBe(true);
});
it("发现业务流程，按需装载后下一轮只提供有界工具集，切换不会积累全部目录", () => {
  const registry = [tool("project.get"), tool("todo.list"), tool("todo.create", "write"), tool("role.assign", "write")];
  const tools = new AssistantModelTools(registry, new Set(["project.get"]), true);
  expect(tools.discover().workflows).toHaveLength(21);
  expect(tools.discover().workflows.some(flow => String(flow.id) === "connections")).toBe(false);
  expect(tools.definitions().map(t => t.function.name)).not.toContain("propose_todo_create");
  tools.load("personal");
  expect(tools.definitions().map(t => t.function.name)).toContain("propose_todo_create");
  tools.load("organization");
  expect(tools.definitions().map(t => t.function.name)).not.toContain("propose_todo_create");
  expect(tools.definitions().length).toBeLessThanOrEqual(128);
});
it("无持久会话不加载写能力，未知流程拒绝", () => {
  const tools = new AssistantModelTools([tool("todo.create", "write"), tool("todo.list")], new Set(), false);
  tools.load("personal");
  expect(tools.definitions().some(t => t.function.name.startsWith("propose_"))).toBe(false);
  expect(() => tools.load("not-a-workflow")).toThrow();
});
it.each([ ["attachment.upload", "artifactId"], ["import.create", "artifactId"], ["integration.create", "credentialRef"] ])("%s模型契约只收受控引用", (name, replacement) => {
  const definition = { ...tool(name, "write"), inputSchema: { type: "object", properties: { contentBase64: {type:"string"}, token: {type:"string"}, filename:{type:"string"} }, required:["contentBase64","token","filename"], additionalProperties:false } };
  const schema = assistantInputSchema(definition);
  expect(schema.properties).toHaveProperty(replacement);
  expect(schema.properties).not.toHaveProperty(name === "integration.create" ? "token" : "contentBase64");
  expect(schema.required).toContain(replacement);
});

it("模型契约不暴露确认字段，资源所属项目由服务端解析，当前附件使用受控引用", () => {
  const original = { ...tool("attachment.upload", "write"), inputSchema: { type: "object", properties: { projectId: { type: "string" }, targetId: { type: "string" }, originalName: { type: "string" }, dataBase64: { type: "string" }, userConfirmed: { type: "boolean" } }, required: ["projectId", "targetId", "originalName", "dataBase64", "userConfirmed"], additionalProperties: false } };
  const schema = assistantInputSchema(original);
  expect(schema.properties).not.toHaveProperty("userConfirmed");
  expect(schema.properties).not.toHaveProperty("dataBase64");
  expect(schema.required).toEqual(["targetId", "originalName", "artifactId"]);
  expect(original.inputSchema.required).toContain("userConfirmed");
});

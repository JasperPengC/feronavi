// @vitest-environment node
import { expect, it } from "vitest";
import { AjvJsonSchemaValidator } from "@modelcontextprotocol/sdk/validation/ajv";
import type { ToolDef } from "../src/server/application/capabilities/tools.ts";
import { codeReadOutputSchema } from "../src/server/application/code-mode/read-output.ts";
import { encodeCodeJson } from "../src/server/application/code-mode/json.ts";
import { codeReadShape, codeSchemaIssue } from "../src/server/application/code-mode/read-shape.ts";
const tool: ToolDef = { name: "fixture.read", kind: "read", description: "fixture", inputSchema: { type: "object" }, handler: async () => ({}) };
const validator = new AjvJsonSchemaValidator();
it("字段访问元数据只保留契约形状、共享引用并保持原Schema不变", () => {
  const schema = { type: "object", properties: { revision: { $ref: "#/$defs/revision" }, previous: { $ref: "#/$defs/revision" } }, additionalProperties: false,
    description: "非结构文字不送入执行元数据", $defs: { revision: { type: "object", properties: { title: { type: "string" } }, additionalProperties: false } } };
  const before = structuredClone(schema), shape = codeReadShape(schema)!;
  const root = shape.nodes[shape.root]!;
  expect(shape.nodes[root.fields!.revision!]!.ref).toBe(shape.nodes[root.fields!.previous!]!.ref);
  expect(JSON.stringify(shape)).not.toContain("非结构文字");
  expect(() => encodeCodeJson(shape)).not.toThrow();
  expect(schema).toEqual(before);
});
it.each(["$id", "$dynamicRef", "patternProperties"])("%s复杂Schema保留原验证器，不猜测闭合字段", keyword => {
  const schema = { type: "object", properties: { id: { type: "string" } }, additionalProperties: false, [keyword]: keyword === "patternProperties" ? { "^custom": { type: "string" } } : "https://schema.test.invalid/field" };
  expect(codeReadShape(schema)).toBeUndefined();
});
it("JSON指针转义的定义名保留可解析的引用目标", () => {
  const schema = { type: "object", properties: { value: { $ref: "#/$defs/a~1b" } }, required: ["value"], $defs: { "a/b": { type: "string", pattern: "^safe-" } } };
  const validate = validator.getValidator(codeReadOutputSchema({ ...tool, outputSchema: schema }));
  expect(validate({ value: "safe-value" }).valid).toBe(true);
  expect(validate({ value: "outside" }).valid).toBe(false);
});
it("内嵌资源的定义在其自身URI作用域解析，裁剪不添加无效根定义", () => {
  const schema = { type: "object", properties: { item: {
    $id: "https://schema.test.invalid/item", type: "object", properties: { value: { $ref: "#/$defs/value" } }, required: ["value"], $defs: { value: { type: "integer" } },
  } }, required: ["item"], $defs: { retained: { type: "string" } } };
  const compact = codeReadOutputSchema({ ...tool, outputSchema: schema });
  expect(() => encodeCodeJson(compact)).not.toThrow();
  const validate = validator.getValidator(compact);
  expect(validate({ item: { value: 12 } }).valid).toBe(true);
  expect(validate({ item: { value: "twelve" } }).valid).toBe(false);
});
it.each(["$dynamicRef", "$recursiveRef"])("%s引用保持原定义，不能当作没有静态引用裁空", keyword => {
  const schema = { type: "object", properties: { value: { [keyword]: "#/$defs/value" } }, $defs: { value: { type: "string" } } };
  expect(codeReadOutputSchema({ ...tool, outputSchema: schema })).toEqual(schema);
});
it("精确契约仅携带仍被引用的定义，移除展开根对象的重复副本，递归引用保持可验证", () => {
  const schema = { type: "object", properties: { id: { type: "string" }, child: { $ref: "#/$defs/child" } }, required: ["id"], $defs: {
    root: { type: "object", properties: { unused: { type: "string" } }, description: "x".repeat(1000) },
    child: { type: "object", properties: { name: { type: "string" }, next: { $ref: "#/$defs/child" } }, required: ["name"] },
  } };
  const original = structuredClone(schema);
  const compact = codeReadOutputSchema({ ...tool, outputSchema: schema });
  expect(Object.keys(compact.$defs as object)).toEqual(["child"]);
  expect(validator.getValidator(compact)({ id: "id", child: { name: "one", next: { name: "two" } } }).valid).toBe(true);
  expect(validator.getValidator(compact)({ id: "id", child: { name: "one", next: {} } }).valid).toBe(false);
  expect(schema).toEqual(original);
});
it("Code精确读取契约对应已解包业务值，普通MCP原输出契约仍保留信封", () => {
  const definition: ToolDef = { ...tool, resultEnvelope: true, outputSchema: {
    type: "object", properties: { replayed: { type: "boolean" }, result: {
      type: "object", properties: { id: { type: "string" } }, required: ["id"],
    } }, required: ["replayed", "result"],
  } };
  expect(validator.getValidator(codeReadOutputSchema(definition))({ id: "read-id" }).valid).toBe(true);
  expect(validator.getValidator(definition.outputSchema)({ id: "read-id" }).valid).toBe(false);
});
it("生成契约的根定义直接呈现业务字段，保留内部引用且不重新引入result信封", () => {
  const definition: ToolDef = { ...tool, resultEnvelope: true, outputSchema: {
    type: "object", properties: { result: { $ref: "#/$defs/page" } }, required: ["result"], $defs: {
      page: { type: "object", properties: { items: { type: "array", items: { $ref: "#/$defs/item" } }, total: { type: "integer" } }, required: ["items", "total"], additionalProperties: false },
      item: { type: "object", properties: { dueDate: { type: "string" } }, required: ["dueDate"] },
    },
  } };
  const schema = codeReadOutputSchema(definition);
  expect(schema.properties).toHaveProperty("items");
  expect(schema.properties).toHaveProperty("total");
  expect(JSON.stringify(schema)).not.toContain("__codeEnvelope");
  const validate = validator.getValidator(schema);
  expect(validate({ items: [{ dueDate: "2026-11-27" }], total: 1 }).valid).toBe(true);
  expect(validate({ items: [{}], total: 1 }).valid).toBe(false);
});
it("解包后的读取契约仍能解析根定义和result内部JSON指针，不丢失引用目标", () => {
  const definition: ToolDef = { ...tool, resultEnvelope: true, outputSchema: {
    type: "object", $defs: { identity: { type: "string", pattern: "^item-" } },
    properties: { result: {
      type: "object", properties: {
        id: { $ref: "#/$defs/identity" },
        alias: { $ref: "#/properties/result/properties/id" },
      }, required: ["id", "alias"],
    } }, required: ["result"],
  } };
  const validate = validator.getValidator(codeReadOutputSchema(definition));
  expect(validate({ id: "item-1", alias: "item-2" }).valid).toBe(true);
  expect(validate({ id: "outside", alias: "item-2" }).valid).toBe(false);
  expect(validate({ id: "item-1", alias: "outside" }).valid).toBe(false);
});
it.each(["attachment.download", "project.report"])("%s精确契约不要求模型无法获得的二进制，只声明安全下载引用", name => {
  const schema = codeReadOutputSchema({ ...tool, name, outputSchema: { type: "object", properties: { dataBase64: { type: "string" } }, required: ["dataBase64"] } });
  const validate = validator.getValidator(schema);
  expect(validate({ filename: "report.pdf", mimeType: "application/pdf", sizeBytes: 123, downloadUrl: "/download" }).valid).toBe(true);
  expect(validate({ dataBase64: "private" }).valid).toBe(false);
  expect(JSON.stringify(schema)).not.toContain("Base64");
});

it("字段诊断只列出真实契约字段且限制输出，不能用无效节点反射任意路径", () => {
  const shape = codeReadShape({ type: "object", properties: Object.fromEntries(Array.from({ length: 40 }, (_, i) => [`field${i}`, { type: "string" }])), additionalProperties: false })!;
  const issue = codeSchemaIssue("fixture.read", shape, [shape.root])!;
  expect(issue.locations[0]!.fields).toHaveLength(32);
  expect(issue.locations[0]!.complete).toBe(false);
  expect(codeSchemaIssue("fixture.read", shape, [-1])).toBeUndefined();
  expect(codeSchemaIssue("fixture.read", shape, [99999])).toBeUndefined();
});

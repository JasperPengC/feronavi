// @vitest-environment node
import { expect, it } from "vitest";
import { codeSchemaAtPath, makeCodeRef, resolveCodeRefs, validateCodeReferences } from "../src/server/application/code-mode/references.ts";
const schema = { type: "object", properties: { id: { type: "string" }, version: { type: "integer" } } };
const source = new Map([["s1", { outputSchema: schema }]]);
it("依赖结果必须已经验证", () => {
  const ref = makeCodeRef({ stepId: "s1" }, ["id"]);
  expect(resolveCodeRefs({ parentId: ref }, new Map([["s1", { verified: true, value: { id: "new-id" } }]]))).toEqual({ parentId: "new-id" });
  expect(() => resolveCodeRefs({ parentId: ref }, new Map())).toThrow("REFERENCE_UNAVAILABLE");
  expect(() => resolveCodeRefs({ parentId: ref }, new Map([["s1", { verified: false, value: { id: "new-id" } }]]))).toThrow("REFERENCE_UNAVAILABLE");
});
it("解析受限本地契约引用和可空输出，但不接受任意外部引用", () => {
  const contract = { properties: { result: { anyOf: [{ type: "null" }, { $ref: "#/$defs/Entity" }] } }, $defs: { Entity: schema } };
  expect(codeSchemaAtPath(contract, ["result", "version"])).toEqual({ type: "integer" });
  expect(() => codeSchemaAtPath({ properties: { result: { $ref: "https://example.test/schema" } } }, ["result", "id"])).toThrow(expect.objectContaining({ code: "INVALID_REFERENCE" }));
  expect(() => codeSchemaAtPath({ properties: { result: { anyOf: [schema, { properties: { other: { type: "string" } } }] } } }, ["result", "id"])).toThrow(expect.objectContaining({ code: "INVALID_REFERENCE" }));
});
it("拒绝跨计划、原型路径与范围变更引用", () => {
  expect(() => makeCodeRef({ stepId: "s1" }, ["__proto__"])).toThrow("INVALID_REFERENCE");
  expect(() => validateCodeReferences({ parentId: makeCodeRef({ stepId: "other" }, ["id"]) }, source)).toThrow(expect.objectContaining({ code: "INVALID_REFERENCE" }));
  expect(() => validateCodeReferences({ projectId: makeCodeRef({ stepId: "s1" }, ["id"]) }, source)).toThrow(expect.objectContaining({ code: "INVALID_REFERENCE" }));
});
it("只允许声明的前序输出字段", () => {
  expect(() => validateCodeReferences({ parentId: makeCodeRef({ stepId: "s1" }, ["extra"]) }, source)).toThrow(expect.objectContaining({ code: "INVALID_REFERENCE" }));
  expect(validateCodeReferences({ expectedVersion: makeCodeRef({ stepId: "s1" }, ["version"]) }, source)).toEqual([{ parameterPath: ["expectedVersion"], stepId: "s1", outputPath: ["version"], outputSchema: { type: "integer" } }]);
});

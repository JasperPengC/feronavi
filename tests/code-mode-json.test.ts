// @vitest-environment node
import { expect, it } from "vitest";
import { encodeCodeJson, hashCodeJson } from "../src/server/application/code-mode/json.ts";

it("UTF-8字节预算包含中文编码", () => {
  expect(encodeCodeJson("中", { bytes: 5 })).toBe('"中"');
  expect(() => encodeCodeJson("中", { bytes: 4 })).toThrow("OUTPUT_LIMIT_EXCEEDED");
});
it("请求规范哈希不随对象键顺序改变", () => {
  expect(hashCodeJson({ b: 2, a: 1 })).toBe(hashCodeJson({ a: 1, b: 2 }));
  expect(hashCodeJson([1, 2])).not.toBe(hashCodeJson([2, 1]));
});
it.each([NaN, Infinity, undefined, () => null, 1n])("拒绝非JSON值 %s", value => {
  expect(() => encodeCodeJson(value)).toThrow("INVALID_JSON");
});
it("拒绝循环、原型键和访问器，且不执行getter", () => {
  const cycle: { self?: unknown } = {}; cycle.self = cycle;
  expect(() => encodeCodeJson(cycle)).toThrow("INVALID_JSON");
  expect(() => encodeCodeJson(JSON.parse('{"__proto__":{}}'))).toThrow("INVALID_JSON");
  let read = false;
  expect(() => encodeCodeJson({ get value() { read = true; return 1; } })).toThrow("INVALID_JSON");
  expect(read).toBe(false);
});
it("遍历深度和节点数有限", () => {
  let deep: unknown = null; for (let i = 0; i < 33; i++) deep = { deep };
  expect(() => encodeCodeJson(deep)).toThrow("JSON_LIMIT_EXCEEDED");
  expect(() => encodeCodeJson(new Array(20000).fill(null))).toThrow("JSON_LIMIT_EXCEEDED");
});

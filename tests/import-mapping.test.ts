import { describe, expect, it } from "vitest";
import { importMappingSignature, normalizeImportMapping, observedImportValues } from "../src/shared/import-mapping.ts";

describe("完整导入映射快照", () => {
  it("所有影响结果的字段均使预演签名失效，键重排不改变语义", () => {
    const base = { fieldMap: { 标题: "title", 指派: "assignee" }, valueMaps: { priority: { 高: "HIGH", 低: "LOW" } },
      userMap: { Alice: "m1" }, externalIdColumn: "编号", defaultType: "TASK" as const };
    const signature = importMappingSignature(base);
    expect(signature).toBe(importMappingSignature({ ...base, fieldMap: { 指派: "assignee", 标题: "title" }, valueMaps: { priority: { 低: "LOW", 高: "HIGH" } } }));
    for (const patch of [{ userMap: { Alice: "m2" } }, { valueMaps: { priority: { 高: "URGENT" } } },
      { defaultType: "DEFECT" as const }, { externalIdColumn: null }, { fieldMap: { 标题: "title" } }]) {
      expect(importMappingSignature({ ...base, ...patch })).not.toBe(signature);
    }
  });
  it("跳过列不提交，规范化快照不共享嵌套引用且不携带执行元数据", () => {
    const input = { fieldMap: { 标题: "title", 备注: "" }, userMap: { Alice: "m1" }, valueMaps: { type: { Bug: "DEFECT" } }, preview: { willCreate: 5 } };
    const snapshot = normalizeImportMapping(input);
    expect(snapshot).toEqual({ fieldMap: { 标题: "title" }, userMap: { Alice: "m1" }, valueMaps: { type: { Bug: "DEFECT" } }, externalIdColumn: null, defaultType: "TASK" });
    snapshot.userMap.Alice = "m2"; snapshot.valueMaps.type!.Bug = "TASK";
    expect(input.userMap.Alice).toBe("m1"); expect(input.valueMaps.type.Bug).toBe("DEFECT");
  });
  it("观察值去重且受限，超过限额必须明确标记", () => {
    const rows = [{ 人: "Alice" }, { 人: "Alice" }, { 人: "" }, { 人: "Bob" }, { 人: "Carol" }];
    expect(observedImportValues(rows, "人", 2)).toEqual({ values: ["Alice", "Bob"], truncated: true });
    expect(observedImportValues(rows, "人", 3)).toEqual({ values: ["Alice", "Bob", "Carol"], truncated: false });
    expect(observedImportValues(Array.from({ length: 101 }, (_, i) => ({ x: String(i) })), "x").values).toHaveLength(100);
  });
});

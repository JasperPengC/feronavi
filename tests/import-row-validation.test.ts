import { describe, expect, it } from "vitest";
import { isImportDate, validateImportNumber } from "../src/shared/import-row-validation.ts";
describe("导入日历日期与故事点", () => {
  it.each(["2026-02-30", "2026-13-01", "2026-2-3", "0000-01-01", "2026/01/01", "2025-02-29"])("拒绝非法或模糊日期 %s", value => expect(isImportDate(value)).toBe(false));
  it.each(["2024-02-29", "2026-12-31", "0001-01-01"])("接受实际日期 %s", value => expect(isImportDate(value)).toBe(true));
  it.each(["Infinity", "NaN", "-1", "100000", " ", "abc"])("拒绝非法故事点 %s", value => expect(validateImportNumber(value)).toBe(false));
  it.each(["0", "1.5", "99999"])("接受有限合法故事点 %s", value => expect(validateImportNumber(value)).toBe(true));
});

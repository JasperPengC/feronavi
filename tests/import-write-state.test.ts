import { afterEach, describe, expect, it, vi } from "vitest";
import { readUnverifiedImportWrites, saveUnverifiedImportWrites } from "../src/client/lib/import-write-state.ts";
afterEach(() => vi.unstubAllGlobals());
describe("未知导入写入会话保护", () => {
  it.each([null, JSON.stringify({ confirm: ["old"], rollback: [] })])("存储可读但写入超限时，保留最新内存状态（%s）", stored => {
    const key = `quota-${stored}`;
    vi.stubGlobal("sessionStorage", { getItem: () => stored, setItem: () => { throw new DOMException("full", "QuotaExceededError"); } });
    const state = { confirm: ["batch-1"], rollback: ["batch-2"] };
    saveUnverifiedImportWrites(key, state);
    expect(readUnverifiedImportWrites(key)).toEqual(state);
    saveUnverifiedImportWrites(key, { confirm: [], rollback: [] });
    expect(readUnverifiedImportWrites(key)).toEqual({ confirm: [], rollback: [] });
  });
});

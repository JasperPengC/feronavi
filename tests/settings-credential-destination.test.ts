// @vitest-environment node
import { beforeEach, expect, it, vi } from "vitest";
const state = vi.hoisted(() => ({ rows: [] as { key: string; value: unknown; isSecret: boolean }[], writes: vi.fn(), locks: vi.fn() }));
vi.mock("../src/db/index.ts", () => ({
  inTransaction: async (fn: () => unknown) => fn(),
  sql: async () => { state.locks(); return []; },
  db: {
    select: () => {
      const q = { from: () => q, where: async () => state.rows, orderBy: async () => state.rows };
      return q;
    },
    delete: () => ({ where: async () => { state.writes(); } }),
    insert: () => ({ values: (value: unknown) => ({ onConflictDoUpdate: async () => { state.writes(value); } }) }),
  },
}));
vi.mock("../src/server/services/crypto.service.ts", () => ({ decryptSecret: (v: string) => v, encryptSecret: (v: string) => v, maskSecret: () => "********", isEncrypted: () => true }));
import { putSettings } from "../src/server/services/setting.service.ts";
beforeEach(() => { vi.clearAllMocks(); state.rows = []; });

for (const prefix of ["ai", "ai.chat"]) {
  const baseKey = prefix === "ai" ? "ai.baseUrl" : "ai.chatBaseUrl";
  const secretKey = prefix === "ai" ? "ai.apiKey" : "ai.chatApiKey";
  const saved = () => { state.rows = [{ key: baseKey, value: "https://saved.example/v1", isSecret: false }, { key: secretKey, value: "encrypted-fixture", isSecret: true }]; };
  it.each([undefined, null, "", "********"])(`${prefix} 换地址时沿用旧密钥必须拒绝：%s`, async placeholder => {
    saved();
    await expect(putSettings({ [baseKey]: "https://different.example/v1", ...(placeholder === undefined ? {} : { [secretKey]: placeholder }) })).rejects.toMatchObject({ code: "VALIDATION" });
    expect(state.writes).not.toHaveBeenCalled();
  });
  it(`${prefix} 无原始地址的孤立密钥不能在新增地址时沿用`, async () => {
    state.rows = [{ key: secretKey, value: "encrypted-fixture", isSecret: true }];
    await expect(putSettings({ [baseKey]: "https://different.example/v1" })).rejects.toMatchObject({ code: "VALIDATION" });
    expect(state.writes).not.toHaveBeenCalled();
  });
  it(`${prefix} 同地址尾斜杠兼容掩码回显`, async () => {
    saved();
    await expect(putSettings({ [baseKey]: "https://saved.example/v1/", [secretKey]: "********" })).resolves.toBeDefined();
  });
  it(`${prefix} 更换地址并提供新密钥允许`, async () => {
    saved();
    await expect(putSettings({ [baseKey]: "https://different.example/v1", [secretKey]: "new-fixture" })).resolves.toBeDefined();
  });
  it(`${prefix} 没有保存密钥的配置可更换地址`, async () => {
    await expect(putSettings({ [baseKey]: "https://different.example/v1" })).resolves.toBeDefined();
  });
  it(`${prefix} 显式删除地址允许，残留密钥保持不可发送`, async () => {
    saved();
    await expect(putSettings({ [baseKey]: null })).resolves.toBeDefined();
  });
}

it("普通非AI设置无需读取或锁定模型配置", async () => {
  await expect(putSettings({ "audit.retentionDays": 30 })).resolves.toBeDefined();
  expect(state.locks).not.toHaveBeenCalled();
});

it("独立 MCP Code 反代地址可通过实际设置服务保存和回显", async () => {
  const value = "https://proxy.example/code";
  state.rows = [{ key: "mcp.codePublicUrl", value, isSecret: false }];
  await expect(putSettings({ "mcp.codePublicUrl": value })).resolves.toEqual(state.rows);
  expect(state.writes).toHaveBeenCalledWith(expect.objectContaining({ key: "mcp.codePublicUrl", value, isSecret: false }));
  expect(state.locks).not.toHaveBeenCalled();
});

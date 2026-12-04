// @vitest-environment node
import { beforeEach, expect, it, vi } from "vitest";
import { PgDialect } from "drizzle-orm/pg-core";
const fake = vi.hoisted(() => ({
  row: {} as Record<string, unknown>,
  outbound: vi.fn(async () => Response.json({ data: [{ id: "model" }] })),
  update: vi.fn(),
  decrypt: vi.fn(() => "fixture-key"),
  duringValidation: undefined as (() => void) | undefined,
}));
vi.mock("../src/db/index.ts", () => ({
  db: {
    transaction: async (fn: () => unknown) => fn(),
    select: () => {
      const q = { from: () => q, where: () => q, limit: async () => [fake.row] };
      return q;
    },
    update: () => ({ set: (patch: Record<string, unknown>) => {
      fake.update(patch);
      return { where: (condition: never) => ({ returning: async () => {
        const { sql: statement, params } = new PgDialect().sqlToQuery(condition);
        const keyMatches = statement.includes('"api_key_encrypted" is null') ? fake.row.apiKeyEncrypted === null : params.includes(fake.row.apiKeyEncrypted);
        if (params.length > 1 && (!params.includes(fake.row.baseUrl) || !keyMatches)) return [];
        return [{ ...fake.row, ...patch }];
      } }) };
    } }),
  },
  sql: async (strings: TemplateStringsArray) => {
    const text = strings.join("");
    if (text.includes("select (select count")) return [{ pages: 0, chunks: 0 }];
    if (text.includes("insert into ai_embedding_change")) return [{ id: "preview", status: "PREVIEW", target_model: "vector", target_revision: "revision", total: 0, processed: 0, created_at: new Date(), expires_at: new Date() }];
    return [];
  },
}));
vi.mock("../src/server/permission/engine.ts", () => ({ can: () => true }));
vi.mock("../src/server/lib/url-safety.ts", () => ({ assertSafeOutboundUrl: async () => { fake.duringValidation?.(); } }));
vi.mock("../src/server/lib/safe-fetch.ts", () => ({ safeOutboundFetch: fake.outbound }));
vi.mock("../src/server/services/crypto.service.ts", () => ({ decryptSecret: fake.decrypt, encryptSecret: (value: string) => value }));
vi.mock("../src/server/services/setting.service.ts", () => ({ putSettings: vi.fn(), deleteSettings: vi.fn(), getSettingRaw: vi.fn() }));
vi.mock("../src/server/services/ai-usage.service.ts", () => ({ beginAiCall: vi.fn(), settleAiCall: vi.fn() }));
vi.mock("../src/server/services/ai-effective-config.service.ts", () => ({ readEffectiveModel: async () => null }));
vi.mock("../src/server/services/job.service.ts", () => ({ enqueue: vi.fn() }));
import { listModelsForProvider, updateProvider } from "../src/server/services/ai-config.service.ts";
import { previewEmbeddingChange } from "../src/server/services/ai-embedding-change.service.ts";
const actor = { memberId: "admin" } as never;
const id = "00000000-0000-4000-8000-000000000001";
beforeEach(() => {
  vi.clearAllMocks();
  fake.duringValidation = undefined;
  fake.row = { id, provider: "OPENAI_COMPAT", baseUrl: "https://saved.vendor.example/v1", apiKeyEncrypted: "encrypted-fixture", model: "chat", embeddingModel: "vector", purpose: "LLM", isDefault: false, isActive: true };
});
it.each(["https://different.vendor.example/v1", "https://saved.vendor.example/other"])("已保存密钥不能用于临时新地址 %s", async baseUrl => {
  await expect(listModelsForProvider(actor, id, { baseUrl })).rejects.toMatchObject({ code: "VALIDATION" });
  expect(fake.outbound).not.toHaveBeenCalled();
  expect(fake.decrypt).not.toHaveBeenCalled();
});
it("同一地址的尾斜杠不妨碍使用已保存密钥", async () => {
  await expect(listModelsForProvider(actor, id, { baseUrl: "https://saved.vendor.example/v1/" })).resolves.toEqual({ models: ["model"] });
  expect(fake.outbound).toHaveBeenCalledWith("https://saved.vendor.example/v1/models", expect.objectContaining({ headers: { authorization: "Bearer fixture-key" } }));
});
it("没有保存密钥的 Ollama 仍可探测新地址", async () => {
  fake.row = { ...fake.row, provider: "OLLAMA", apiKeyEncrypted: null };
  await expect(listModelsForProvider(actor, id, { baseUrl: "https://different.vendor.example" })).resolves.toEqual({ models: [] });
  expect(fake.outbound).toHaveBeenCalledWith("https://different.vendor.example/api/tags", expect.objectContaining({ headers: {} }));
});
it("更换保存地址必须显式提供新密钥", async () => {
  await expect(updateProvider(actor, id, { baseUrl: "https://different.vendor.example/v1" })).rejects.toMatchObject({ code: "VALIDATION" });
  expect(fake.update).not.toHaveBeenCalled();
});
it("显式新密钥与新地址一起保存", async () => {
  await expect(updateProvider(actor, id, { baseUrl: "https://different.vendor.example/v1", apiKey: "new-fixture" })).resolves.toMatchObject({ baseUrl: "https://different.vendor.example/v1" });
  expect(fake.update).toHaveBeenCalledWith(expect.objectContaining({ apiKeyEncrypted: "new-fixture" }));
});
it("校验期间并发保存的新地址和密钥不能被过期请求错配", async () => {
  fake.duringValidation = () => { fake.row = { ...fake.row, baseUrl: "https://new.vendor.example/v1", apiKeyEncrypted: "new-encrypted-fixture" }; };
  await expect(updateProvider(actor, id, { baseUrl: "https://saved.vendor.example/v1" })).rejects.toMatchObject({ code: "VERSION_CONFLICT" });
  expect(fake.row).toMatchObject({ baseUrl: "https://new.vendor.example/v1", apiKeyEncrypted: "new-encrypted-fixture" });
});
it("无密钥供应商使用 IS NULL 并发前置条件，仍可更换地址", async () => {
  fake.row = { ...fake.row, apiKeyEncrypted: null };
  await expect(updateProvider(actor, id, { baseUrl: "https://new.vendor.example/v1" })).resolves.toMatchObject({ baseUrl: "https://new.vendor.example/v1", apiKeyEncrypted: undefined });
});
it("无密钥快照在校验期间被增加密钥时不能错配", async () => {
  fake.row = { ...fake.row, apiKeyEncrypted: null };
  fake.duringValidation = () => { fake.row = { ...fake.row, apiKeyEncrypted: "new-encrypted-fixture" }; };
  await expect(updateProvider(actor, id, { baseUrl: "https://new.vendor.example/v1" })).rejects.toMatchObject({ code: "VERSION_CONFLICT" });
  expect(fake.row.baseUrl).toBe("https://saved.vendor.example/v1");
});
it("向量变更预览不得把旧密钥组合到新地址", async () => {
  fake.row = { ...fake.row, purpose: "EMBEDDING", isDefault: true };
  await expect(previewEmbeddingChange(actor, { action: "update", id, patch: { baseUrl: "https://different.vendor.example/v1" } })).rejects.toMatchObject({ code: "VALIDATION" });
  expect(fake.decrypt).not.toHaveBeenCalled();
});
it("向量变更预览允许显式新密钥和新地址", async () => {
  fake.row = { ...fake.row, purpose: "EMBEDDING", isDefault: true };
  await expect(previewEmbeddingChange(actor, { action: "update", id, patch: { baseUrl: "https://different.vendor.example/v1", apiKey: "new-fixture" } })).resolves.toMatchObject({ targetHost: "different.vendor.example" });
});

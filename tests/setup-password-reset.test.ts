// @vitest-environment node
import { afterEach, expect, it, vi } from "vitest";
import Fastify from "fastify";
const fake = vi.hoisted(() => ({ publicUrl: null as unknown, mail: {} as unknown }));
vi.mock("../src/server/services/setup.service.ts", () => ({ getState: async () => ({ initialized: true, schemaReady: true }) }));
vi.mock("../src/server/repos/setting.repo.ts", () => ({}));
vi.mock("../src/server/services/setting.service.ts", () => ({ getSettingRaw: async () => fake.publicUrl }));
vi.mock("../src/server/services/mail.service.ts", () => ({ loadMailConfig: async () => fake.mail }));
import { registerSetupRoutes } from "../src/server/routes/setup.ts";
const apps: ReturnType<typeof Fastify>[] = [];
afterEach(async () => { await Promise.all(apps.splice(0).map(app => app.close())); });
it.each([
  ["https://work.example.test/api/v1/mcp", true],
  ["http://localhost:3000/mcp", true],
  [null, false], ["", false], ["invalid", false],
  ["javascript:alert(1)", false], ["https://user:secret@example.test", false],
])("自助找回能力标志与可信地址 %s 一致", async (publicUrl, enabled) => {
  fake.publicUrl = publicUrl; fake.mail = {};
  const app = Fastify(); apps.push(app); await registerSetupRoutes(app);
  const response = await app.inject("/api/v1/setup/state");
  expect(response.statusCode).toBe(200);
  expect(response.json().passwordResetEnabled).toBe(enabled);
});
it("有可信地址但未启用邮件时不显示自助找回", async () => {
  fake.publicUrl = "https://work.example.test/mcp"; fake.mail = null;
  const app = Fastify(); apps.push(app); await registerSetupRoutes(app);
  expect((await app.inject("/api/v1/setup/state")).json().passwordResetEnabled).toBe(false);
});

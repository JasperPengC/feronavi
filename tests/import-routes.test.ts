// @vitest-environment node
import { afterEach, describe, expect, it, vi } from "vitest";
import Fastify, { type FastifyInstance } from "fastify";
import type { Actor } from "../src/server/permission/actor.ts";
const calls = vi.hoisted(() => ({ dryRun: vi.fn(async () => ({ fingerprint: "a".repeat(64) })), confirm: vi.fn(async () => ({ created: 1 })) }));
vi.mock("../src/server/services/import.service.ts", () => calls);
import { registerImportRoutes } from "../src/server/routes/imports.ts";
const id = "22222222-2222-4222-8222-222222222222";
const actor = { memberId: "test" } as Actor;
let app: FastifyInstance;
afterEach(async () => { await app?.close(); vi.clearAllMocks(); });
describe("导入 HTTP 预演快照合同", () => {
  it("预演与确认均传递用户核对的指纹，旧空载荷兼容", async () => {
    app = Fastify();
    app.decorate("csrfProtection", async () => {});
    app.addHook("onRequest", async req => { req.actor = actor; });
    await registerImportRoutes(app);
    const expectedFingerprint = "a".repeat(64);
    for (const [route, fn] of [["dry-run", calls.dryRun], ["confirm", calls.confirm]] as const) {
      const result = await app.inject({ method: "POST", url: `/api/v1/imports/${id}/${route}`, payload: { expectedFingerprint } });
      expect(result.statusCode).toBe(200);
      expect(fn).toHaveBeenLastCalledWith(actor, id, { expectedFingerprint });
      const legacy = await app.inject({ method: "POST", url: `/api/v1/imports/${id}/${route}`, payload: {} });
      expect(legacy.statusCode).toBe(200);
      expect(fn).toHaveBeenLastCalledWith(actor, id, {});
    }
  });
});

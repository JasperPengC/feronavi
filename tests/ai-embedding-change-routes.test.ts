import { afterEach, expect, it, vi } from "vitest";
import Fastify from "fastify";
import { registerAiRoutes } from "../src/server/routes/ai.ts";
const change = vi.hoisted(() => ({
  previewEmbeddingChange: vi.fn(async () => ({ id: "preview" })),
  confirmEmbeddingChange: vi.fn(async () => ({ status: "PENDING" })),
  listEmbeddingChanges: vi.fn(async () => []),
  cancelEmbeddingChange: vi.fn(async () => ({ ok: true })),
  previewEmbeddingRetry: vi.fn(async () => ({ id: "retry" })),
}));
vi.mock("../src/server/services/ai-embedding-change.service.ts", () => change);
vi.mock("../src/server/services/ai-config.service.ts", () => ({}));
const apps: ReturnType<typeof Fastify>[] = [];
afterEach(async () => {
  await Promise.all(apps.splice(0).map((a) => a.close()));
  vi.clearAllMocks();
});
it("向量变更接口先验证确认字段、票据和 CSRF 再调用服务", async () => {
  const app = Fastify();
  apps.push(app);
  let csrf = 0;
  app.decorate("csrfProtection", async () => {
    csrf++;
  });
  app.addHook("onRequest", async (req) => {
    req.actor = { memberId: "admin" } as never;
  });
  await registerAiRoutes(app);
  const id = "f456b0e4-973c-489d-a6c5-d71b9f596073";
  expect(
    (await app.inject({ method: "GET", url: "/api/v1/ai/embedding-changes" }))
      .statusCode,
  ).toBe(200);
  expect(
    (
      await app.inject({
        method: "POST",
        url: "/api/v1/ai/embedding-changes/preview",
        payload: { action: "rebuild", id },
      })
    ).statusCode,
  ).toBe(200);
  await app.inject({
    method: "POST",
    url: `/api/v1/ai/embedding-changes/${id}/confirm`,
    payload: { token: "abc", modelName: "vector" },
  });
  expect(change.confirmEmbeddingChange).not.toHaveBeenCalled();
  expect(
    (
      await app.inject({
        method: "POST",
        url: `/api/v1/ai/embedding-changes/${id}/confirm`,
        payload: { token: "abc", modelName: "vector", acknowledged: true },
      })
    ).statusCode,
  ).toBe(200);
  expect(change.confirmEmbeddingChange).toHaveBeenCalledOnce();
  expect(csrf).toBe(3);
});

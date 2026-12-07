// @vitest-environment node
import { afterEach, expect, it, vi } from "vitest";
import Fastify, { type FastifyInstance } from "fastify";
import type { Actor } from "../src/server/permission/actor.ts";
import { DomainError } from "../src/shared/errors.ts";

const calls = vi.hoisted(() => ({
  replaceClientPolicies: vi.fn(async (_actor: unknown, _id: string, policies: unknown[]) => policies),
}));
vi.mock("../src/db/index.ts", () => ({ db: {}, sql: {} }));
vi.mock("../src/server/services/mcp-client.service.ts", () => ({
  ...calls,
  MCP_POLICY_EFFECTS: ["ALLOW", "DENY"],
}));
import { ALL_TOOLS } from "../src/server/application/capabilities/tools.ts";
import { registerMcpClientRoutes } from "../src/server/routes/mcp-clients.ts";

const clientId = "22222222-2222-4222-8222-222222222222";
const actor = { memberId: "test" } as Actor;
let app: FastifyInstance;
afterEach(async () => { await app?.close(); vi.clearAllMocks(); });

it("完整工具目录可以整体配置策略，超过目录规模仍拒绝", async () => {
  app = Fastify();
  app.setErrorHandler((error, _req, reply) => {
    if (error instanceof DomainError) return reply.code(error.httpStatus).send({ code: error.code, message: error.message });
    return reply.send(error);
  });
  app.decorate("csrfProtection", async () => {});
  app.addHook("onRequest", async req => { req.actor = actor; });
  await registerMcpClientRoutes(app);
  const policies = ALL_TOOLS.map(tool => ({ toolName: tool.name, effect: "DENY" }));
  expect(policies.length).toBeGreaterThan(200);
  const result = await app.inject({ method: "PUT", url: `/api/v1/mcp-clients/${clientId}/policy`, payload: { policies } });
  expect(result.statusCode).toBe(200);
  expect(result.json().policies).toEqual(policies);
  expect(calls.replaceClientPolicies).toHaveBeenCalledWith(actor, clientId, policies);

  calls.replaceClientPolicies.mockClear();
  const oversized = await app.inject({ method: "PUT", url: `/api/v1/mcp-clients/${clientId}/policy`, payload: { policies: [...policies, policies[0]] } });
  expect(oversized.statusCode).toBe(400);
  expect(calls.replaceClientPolicies).not.toHaveBeenCalled();
});

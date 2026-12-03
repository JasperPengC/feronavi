import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import { z } from "zod";
import { authenticateToken } from "../services/token.service.ts";
import { tokenCodeAccess } from "../services/code-mode-access.ts";
import { assertToolPolicyAllowed } from "../services/mcp-client.service.ts";
import { codeMode } from "../application/code-mode/service.ts";
import { safeCodeError } from "../application/code-mode/context.ts";
import { buildCodeMcpServer } from "../mcp/code-server.ts";
import { DomainError } from "../../shared/errors.ts";
import { ALL_TOOLS } from "../application/capabilities/tools.ts";
import { codeHttpStatus } from "../application/code-mode/limits.ts";

export async function registerCodeModeRoutes(app: FastifyInstance) {
  async function authorize(req: FastifyRequest, reply: FastifyReply) {
    reply.header("Cache-Control", "no-store");
    const bearer = (req.headers.authorization ?? "").replace(/^Bearer\s+/iu, "").trim();
    const auth = bearer ? await authenticateToken(bearer, req.ip ?? null) : null;
    if (!auth) throw new DomainError("FORBIDDEN", "令牌无效或不可用", null);
    return auth;
  }
  app.post("/api/v1/mcp/code", { bodyLimit: 320 * 1024 }, async (req, reply) => {
    const auth = await authorize(req, reply);
    const access = await tokenCodeAccess({ actor: auth.actor, token: auth.ctx }, ALL_TOOLS);
    const controller = new AbortController();
    const server = buildCodeMcpServer(access, name => assertToolPolicyAllowed(auth.ctx.tokenId, name), controller.signal);
    const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined, enableJsonResponse: true });
    reply.hijack();
    reply.raw.setHeader("Cache-Control", "no-store");
    reply.raw.on("close", () => { controller.abort(); void server.close().catch(() => {}); });
    await server.connect(transport);
    await transport.handleRequest(req.raw, reply.raw, req.body);
  });
  async function control(req: FastifyRequest, reply: FastifyReply, kind: "request" | "plan" | "cancel") {
    try {
      const auth = await authorize(req, reply);
      await assertToolPolicyAllowed(auth.ctx.tokenId, kind === "cancel" ? "code.execute" : "code.search");
      const access = await tokenCodeAccess({ actor: auth.actor, token: auth.ctx }, ALL_TOOLS);
      const { id } = z.object({ id: z.string().min(1).max(128) }).parse(req.params);
      if (kind === "cancel") return await codeMode.cancel(access, id);
      if (kind === "plan") return await codeMode.readPlan(access, z.string().uuid().parse(id));
      return await codeMode.readRequest(access, id);
    } catch (error) {
      const safe = error instanceof z.ZodError ? { code: "VALIDATION", message: "参数不合法" } : safeCodeError(error, kind);
      const status = error instanceof DomainError ? error.httpStatus : codeHttpStatus(safe.code);
      return reply.status(status).send(safe);
    }
  }
  app.get("/api/v1/mcp/code/requests/:id", (req, reply) => control(req, reply, "request"));
  app.get("/api/v1/mcp/code/plans/:id", (req, reply) => control(req, reply, "plan"));
  app.post("/api/v1/mcp/code/requests/:id/cancel", (req, reply) => control(req, reply, "cancel"));
}

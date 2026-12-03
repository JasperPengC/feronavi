import type { ToolCtx, ToolDef } from "./capabilities/tools.ts";
import type { CapabilityAccess, CapabilityMetric } from "./tool-gateway.ts";
import { tierAllows } from "../services/token.service.ts";
import { refreshCapabilityContext } from "./capability-context.ts";
import { assertToolPolicyAllowed, recordToolCall } from "../services/mcp-client.service.ts";
import { assertTokenScope } from "./capabilities/guard.ts";
import { DomainError } from "../../shared/errors.ts";
import { codeActorPolicyHash } from "./code-mode/identity.ts";
import { authorizeMcpOperation } from "../services/mcp-operation-authorization.service.ts";
import { assertCapabilityReadResult } from "../services/capability-read-access.ts";

export function tokenCapabilityAccess(initial: ToolCtx, observe?: (metric: CapabilityMetric) => void): CapabilityAccess {
  const policies = new WeakMap<Record<string, unknown>, { actorPolicy: string; projectWhitelist: string[] }>();
  async function refresh(tool: ToolDef) {
    const { actor, token } = await refreshCapabilityContext(initial);
    if (!tierAllows(token, tool.kind)) throw new DomainError("FORBIDDEN", "令牌档位不允许该操作", null);
    await assertToolPolicyAllowed(token.tokenId, tool.name);
    return { actor, token };
  }
  return {
    authorize: async (tool, args) => {
      const ctx = await refresh(tool);
      await recordToolCall(ctx.token.tokenId);
      // Immediate MCP calls retain the guarded handler's domain validation.
      // Capture authority without applying assistant plan preparation.
      policies.set(args, { actorPolicy: codeActorPolicyHash(ctx.actor), projectWhitelist: [...ctx.token.projectWhitelist] });
      return ctx;
    },
    revalidate: async (tool, args, value) => {
      const policy = policies.get(args);
      policies.delete(args);
      if (tool.kind === "write" && policy) {
        const ctx = await refresh(tool).catch(error => {
          if (error instanceof DomainError && error.code === "NOT_FOUND")
            throw new DomainError("FORBIDDEN", "令牌项目范围已变化", null);
          throw error;
        });
        if (!tool.name.startsWith("role.") && policy.actorPolicy !== codeActorPolicyHash(ctx.actor))
          throw new DomainError("FORBIDDEN", "操作权限已变化", null);
        if (ctx.token.projectWhitelist.length && (!policy.projectWhitelist.length || policy.projectWhitelist.some(id => !ctx.token.projectWhitelist.includes(id))))
          throw new DomainError("FORBIDDEN", "令牌项目范围已变化", null);
        // A successful deletion can remove IDs from the original arguments.
        // Recheck current operation authority without resolving those children.
        await authorizeMcpOperation(ctx.actor, tool.name, args);
        return;
      }
      const ctx = await refresh(tool);
      if (policy && policy.actorPolicy !== codeActorPolicyHash(ctx.actor))
        throw new DomainError("FORBIDDEN", "读取权限已变化", null);
      await assertTokenScope(ctx, tool.name, args, tool.scope);
      await tool.authorize?.(ctx, args);
      await assertCapabilityReadResult(ctx, tool, args, value);
    },
    observe,
  };
}

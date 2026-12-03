import type { ToolCtx } from "./capabilities/tools.ts";
import type { Actor, ScopeGrant } from "../permission/actor.ts";
import { loadActor } from "../auth/actor-loader.ts";
import { DomainError } from "../../shared/errors.ts";

/** Preserve the trusted entry ceiling while applying live revocations. */
function restrictActor(initial: Actor, live: Actor): Actor {
  const permissions = new Set([...initial.permissions].filter(key => live.permissions.has(key)));
  const rolePermissions = new Map<string, ReadonlySet<string>>();
  const grants = new Map<string, ScopeGrant>();
  for (const before of initial.grants) {
    const initialPermissions = initial.rolePermissions?.get(before.roleKey) ?? (initial.rolePermissions ? new Set<string>() : initial.permissions);
    const livePermissions = live.rolePermissions?.get(before.roleKey) ?? (live.rolePermissions ? new Set<string>() : live.permissions);
    rolePermissions.set(before.roleKey, new Set([...initialPermissions].filter(key => permissions.has(key) && livePermissions.has(key))));
    for (const current of live.grants) {
      if (before.roleKey !== current.roleKey) continue;
      const grant = before.scopeType === "ORG" ? current : current.scopeType === "ORG" ? before
        : before.scopeType === current.scopeType && before.scopeId === current.scopeId ? current : null;
      if (grant) grants.set(`${grant.roleKey}|${grant.scopeType}|${grant.scopeId ?? ""}`, { ...grant });
    }
  }
  return { ...live, permissions, rolePermissions, grants: [...grants.values()] };
}

export async function refreshCapabilityContext(initial: ToolCtx): Promise<ToolCtx> {
  const { refreshTokenContext } = await import("../services/token.service.ts");
  const token = await refreshTokenContext(initial.token);
  const actor = await refreshCapabilityActor(initial.actor);
  if (token.memberId !== actor.memberId || initial.token.memberId !== actor.memberId)
    throw new DomainError("FORBIDDEN", "账号或令牌已失效", null);
  const projectWhitelist = !initial.token.projectWhitelist.length ? [...token.projectWhitelist]
    : !token.projectWhitelist.length ? [...initial.token.projectWhitelist]
    : initial.token.projectWhitelist.filter(id => token.projectWhitelist.includes(id));
  // An empty intersection must never become the unrestricted [] sentinel.
  if (initial.token.projectWhitelist.length && token.projectWhitelist.length && !projectWhitelist.length)
    throw new DomainError("NOT_FOUND", "资源不存在", null);
  const tiers = [initial.token.tier, token.tier];
  const tier = tiers.includes("READ_ONLY") ? "READ_ONLY" : tiers.includes("READ_WRITE") ? "READ_WRITE" : "ADMIN";
  return { actor, token: { ...token, tier, projectWhitelist } };
}

export async function refreshCapabilityActor(initial: Actor): Promise<Actor> {
  const actor = await loadActor(initial.memberId);
  if (!actor || actor.mustChangePassword || initial.mustChangePassword)
    throw new DomainError("FORBIDDEN", "账号已失效", null);
  return restrictActor(initial, actor);
}

// @vitest-environment node
import { beforeEach, expect, it, vi } from "vitest";
import type { Actor } from "../src/server/permission/actor.ts";
import type { ToolCtx } from "../src/server/application/capabilities/tools.ts";
import { can } from "../src/server/permission/engine.ts";

const state = vi.hoisted(() => ({ live: null as ToolCtx | null }));
vi.mock("../src/server/auth/actor-loader.ts", () => ({ loadActor: async () => state.live!.actor }));
vi.mock("../src/server/services/token.service.ts", () => ({
  refreshTokenContext: async () => state.live!.token,
  tierAllows: (token: ToolCtx["token"], kind: string) => kind === "read" || token.tier !== "READ_ONLY",
}));
vi.mock("../src/server/services/mcp-client.service.ts", () => ({ assertToolPolicyAllowed: async () => {}, recordToolCall: async () => {} }));
vi.mock("../src/db/index.ts", () => ({ db: {} }));
import { tokenCapabilityAccess } from "../src/server/application/token-capability-access.ts";

const action = "work_item:create";
function context(): ToolCtx {
  return {
    actor: { memberId: "member", permissions: new Set([action]), rolePermissions: new Map([["editor", new Set([action])]]),
      grants: [{ roleKey: "editor", scopeType: "ORG", scopeId: null }], mustChangePassword: false } as Actor,
    token: { memberId: "member", tokenId: "token", tier: "READ_WRITE", projectWhitelist: [] },
  };
}
const tool = { name: "workitem.create", kind: "write" as const, description: "", inputSchema: {}, handler: async () => ({}) };
const permissionContext = { memberId: "member", memberProjectIds: new Set<string>(), memberTeamIds: new Set<string>() };
const allowed = (actor: Actor, projectId: string) => can(actor, action, { projectId }, permissionContext);
beforeEach(() => { state.live = context(); });

it("数据库刷新不能提高入口令牌档位", async () => {
  const initial = context(); initial.token.tier = "READ_ONLY";
  await expect(tokenCapabilityAccess(initial).authorize(tool, {})).rejects.toHaveProperty("code", "FORBIDDEN");
});
it("数据库刷新保留入口项目白名单，并应用实时收窄", async () => {
  const initial = context(); initial.token.projectWhitelist = ["a", "b"];
  const access = tokenCapabilityAccess(initial);
  expect((await access.authorize(tool, {})).token.projectWhitelist).toEqual(["a", "b"]);
  state.live!.token.projectWhitelist = ["b", "c"];
  expect((await access.authorize(tool, {})).token.projectWhitelist).toEqual(["b"]);
  state.live!.token.projectWhitelist = ["c"];
  await expect(access.authorize(tool, {})).rejects.toHaveProperty("code", "NOT_FOUND");
});
it("入口空权限与角色表不能被数据库管理员权限覆盖", async () => {
  const initial = context(); initial.actor = { ...initial.actor, permissions: new Set(), rolePermissions: new Map() };
  const refreshed = await tokenCapabilityAccess(initial).authorize(tool, {});
  expect(allowed(refreshed.actor, "a")).toBe(false);
});
it("组织权限刷新受入口的项目授权约束，同一角色的权限不能跨范围借用", async () => {
  const initial = context(); initial.actor.grants = [{ roleKey: "editor", scopeType: "PROJECT", scopeId: "a" }];
  const access = tokenCapabilityAccess(initial);
  const first = await access.authorize(tool, {});
  expect(allowed(first.actor, "a")).toBe(true); expect(allowed(first.actor, "b")).toBe(false);
  state.live!.actor.grants = [{ roleKey: "viewer", scopeType: "ORG", scopeId: null }, { roleKey: "editor", scopeType: "PROJECT", scopeId: "b" }];
  const narrowed = await access.authorize(tool, {});
  expect(allowed(narrowed.actor, "a")).toBe(false); expect(allowed(narrowed.actor, "b")).toBe(false);
});
it("实时项目授权收窄与角色权限撤销立即生效", async () => {
  const access = tokenCapabilityAccess(context());
  state.live!.actor.grants = [{ roleKey: "editor", scopeType: "PROJECT", scopeId: "a" }];
  const narrowed = await access.authorize(tool, {});
  expect(allowed(narrowed.actor, "a")).toBe(true); expect(allowed(narrowed.actor, "b")).toBe(false);
  state.live!.actor.rolePermissions = new Map([["editor", new Set()]]);
  expect(allowed((await access.authorize(tool, {})).actor, "a")).toBe(false);
});
it("手写无角色表的兼容上下文仍按入口权限限制", async () => {
  const initial = context(); delete initial.actor.rolePermissions;
  initial.actor.permissions = new Set();
  expect(allowed((await tokenCapabilityAccess(initial).authorize(tool, {})).actor, "a")).toBe(false);
});
it("读取结束后撤销角色，旧身份读到的结果不可交付", async () => {
  const access = tokenCapabilityAccess(context()), args = { projectId: "a" }, read = { ...tool, kind: "read" as const };
  await access.authorize(read, args);
  state.live!.actor.grants = [];
  await expect(access.revalidate(read, args, {})).rejects.toHaveProperty("code", "FORBIDDEN");
});

// @vitest-environment node
import { expect, it, vi } from "vitest";
import type { Actor } from "../src/server/permission/actor.ts";
import type { ToolDef } from "../src/server/application/capabilities/tools.ts";
const state = vi.hoisted(() => ({ denied: false }));
vi.mock("../src/db/index.ts", () => ({ db: {}, sql: {} }));
vi.mock("../src/server/application/capability-context.ts", () => ({ refreshCapabilityContext: async (ctx: unknown) => ctx, refreshCapabilityActor: async (actor: unknown) => actor }));
vi.mock("../src/server/services/mcp-client.service.ts", () => ({ assertToolPolicyAllowed: async () => { if (state.denied) throw Object.assign(Error("denied"), { code: "FORBIDDEN" }); } }));
import { authorizeAssistantTool } from "../src/server/services/assistant-tool-authorization.ts";
const actor = { memberId: "member", grants: [], permissions: new Set<string>(), mustChangePassword: false } as Actor;
const access = { actor, projectIds: ["project"], token: { memberId: "member", tokenId: "token", tier: "READ_WRITE" as const, projectWhitelist: ["project"] }, check: async () => {} };
const fields: ToolDef = { name: "meta.fields", kind: "read", scope: "identity", description: "", inputSchema: { type: "object" }, handler: async () => ({}) };
it("静态字段定义在项目会话中绑定当前项目，保留受限令牌与工具策略", async () => {
  state.denied = false;
  const result = await authorizeAssistantTool(access, fields, {});
  expect(result.projectId).toBe("project");
  expect(result.scope).toEqual({ kind: "project", projectIds: ["project"] });
  expect(result.ctx.token.projectWhitelist).toEqual(["project"]);
  state.denied = true;
  try { await expect(authorizeAssistantTool(access, fields, {})).rejects.toHaveProperty("code", "FORBIDDEN"); }
  finally { state.denied = false; }
});
it("静态字段例外不能扩大到项目列表或账号能力，空项目会话仍拒绝", async () => {
  await expect(authorizeAssistantTool(access, { ...fields, name: "project.list" }, {})).rejects.toHaveProperty("code", "FORBIDDEN");
  await expect(authorizeAssistantTool({ ...access, projectIds: [], token: undefined }, fields, {})).rejects.toHaveProperty("code", "NOT_FOUND");
});

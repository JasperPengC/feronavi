// @vitest-environment node
import { beforeEach, expect, it, vi } from "vitest";
const state = vi.hoisted(() => ({ row: null as Record<string, unknown> | null }));
vi.mock("../src/db/index.ts", () => ({ db: { select: () => ({ from: () => ({ where: () => ({ limit: async () => state.row ? [state.row] : [] }) }) }) } }));
import { refreshTokenContext } from "../src/server/services/token.service.ts";
const token = { memberId: "member-1", tokenId: "token-1", tier: "READ_WRITE" as const, projectWhitelist: ["old"], requestIp: "192.0.2.5" };
beforeEach(() => { state.row = { memberId: "member-1", tier: "READ_ONLY", projectWhitelist: ["current"], revokedAt: null, expiresAt: null, allowedIpCidrs: [] }; });
it("每次读取当前档位和范围，不重用缓存", async () => {
  const live = await refreshTokenContext(token);
  expect(live.tier).toBe("READ_ONLY"); expect(live.projectWhitelist).toEqual(["current"]);
});
it("运行中新增IP限制立即生效", async () => {
  state.row!.allowedIpCidrs = ["203.0.113.0/24"];
  await expect(refreshTokenContext(token)).rejects.toMatchObject({ code: "FORBIDDEN" });
});
it.each(["revoked", "expired", "ownerChanged", "missing"])("拒绝%s令牌", async kind => {
  if (kind === "revoked") state.row!.revokedAt = new Date();
  if (kind === "expired") state.row!.expiresAt = new Date(0);
  if (kind === "ownerChanged") state.row!.memberId = "member-2";
  if (kind === "missing") state.row = null;
  await expect(refreshTokenContext(token)).rejects.toMatchObject({ code: "FORBIDDEN" });
});

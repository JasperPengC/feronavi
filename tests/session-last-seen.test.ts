// @vitest-environment node
import { beforeEach, expect, it, vi } from "vitest";

const state = vi.hoisted(() => ({
  selectError: null as Error | null,
  updateError: null as Error | null,
  rows: [] as { id: string; memberId: string; expiresAt: Date }[],
  update: vi.fn(),
}));
vi.mock("../src/db/index.ts", () => ({ db: {
  select: () => {
    const query = { from: () => query, where: () => query, limit: async () => {
      if (state.selectError) throw state.selectError;
      return state.rows;
    } };
    return query;
  },
  update: () => ({ set: () => ({ where: async () => {
    state.update();
    if (state.updateError) throw state.updateError;
  } }) }),
} }));
vi.mock("../src/server/auth/cache.ts", () => ({ cacheSet: vi.fn(), cacheDel: vi.fn(), cacheClearAll: vi.fn() }));
import { verifySession } from "../src/server/auth/session.ts";

beforeEach(() => {
  vi.restoreAllMocks();
  state.selectError = null;
  state.updateError = null;
  state.update.mockClear();
  state.rows = [{ id: "session-id", memberId: "member-id", expiresAt: new Date(Date.now() + 60_000) }];
});

it("活跃时间后台写入失败不影响已验证会话，且只记录固定诊断", async () => {
  state.updateError = new Error("sensitive database connection details");
  const warning = vi.spyOn(console, "warn").mockImplementation(() => {});
  await expect(verifySession("fixture-token")).resolves.toEqual(state.rows[0]);
  await new Promise(resolve => setImmediate(resolve));
  expect(warning).toHaveBeenCalledWith("[session] 更新会话活跃时间失败");
  expect(JSON.stringify(warning.mock.calls)).not.toContain("sensitive");
});

it("有效会话仍更新活跃时间", async () => {
  await expect(verifySession("fixture-token")).resolves.toEqual(state.rows[0]);
  expect(state.update).toHaveBeenCalledOnce();
});

it("无效会话不写活跃时间", async () => {
  state.rows = [];
  await expect(verifySession("unknown-token")).resolves.toBeNull();
  expect(state.update).not.toHaveBeenCalled();
});

it("鉴权读取数据库失败仍拒绝，不能当作有效会话", async () => {
  state.selectError = new Error("database unavailable");
  await expect(verifySession("fixture-token")).rejects.toThrow("database unavailable");
  expect(state.update).not.toHaveBeenCalled();
});

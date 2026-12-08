import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { createMemoryHistory, RouterProvider } from "@tanstack/react-router";
import { makeRouter } from "../src/client/router.tsx";
import { setLocale } from "../src/client/i18n/index.ts";

const actor = { memberId: "guide-a", username: "guide-a", name: "甲", permissions: ["project:create"],
  dataScopes: [{ scopeType: "ORG", scopeId: null }], mustChangePassword: false,
  locale: "zh-CN", timezone: "Asia/Shanghai", theme: null };
const project = { id: "05000000-0000-4000-8000-000000000003", key: "DEMO", name: "已有项目", workItemCount: 2,
  description: null, lead: null, status: null, archivedAt: null, createdAt: null, updatedAt: null };
beforeEach(() => { setLocale("zh-CN"); localStorage.clear(); });
afterEach(() => { cleanup(); vi.unstubAllGlobals(); });
function setup({ failed = false, hasProject = false, workItemCount = 2, total = hasProject ? 1 : 0, memberCount = 0, path = "/projects" } = {}) {
  let currentMemberCount = memberCount;
  vi.stubGlobal("fetch", async (input: RequestInfo | URL) => {
    const path = new URL(String(input)).pathname;
    const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
    if (path === "/api/v1/auth/me") return json(actor);
    if (path === "/api/v1/setup/state") return json({ initialized: true });
    if (path === "/api/v1/workbench") return json({ groups: [], total: 0 });
    if (path === "/api/v1/todos") return json([]);
    if (path.endsWith("/members")) return json({ members: Array.from({ length: currentMemberCount }, (_, i) => ({ id: "member-" + i })) });
    if (path === "/api/v1/projects") return failed ? json({ code: "INTERNAL", message: "项目读取失败" }, 500)
      : json({ items: hasProject ? [{ ...project, workItemCount }] : [], total });
    if (path === "/api/v1/notifications") return json({ items: [], unreadCount: 0 });
    if (path === "/api/v1/presence") return json({ online: [], count: 0 });
    return json({}, 404);
  });
  const router = makeRouter(createMemoryHistory({ initialEntries: [path] }));
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  render(<QueryClientProvider client={qc}>{/* @ts-expect-error 测试用 */}<RouterProvider router={router} /></QueryClientProvider>);
  return Object.assign(qc, { setMemberCount: (value: number) => { currentMemberCount = value; } });
}

describe("首次使用实际数据引导", () => {
  it.each(["/projects", "/workbench"])("%s 收起后从页头重开，刷新保留隐藏状态并归还键盘焦点", async (path) => {
    const qc = setup({ path });
    const guide = await screen.findByRole("region", { name: "首次使用" });
    fireEvent.click(within(guide).getByRole("button", { name: "暂时隐藏" }));
    expect(screen.queryByRole("region", { name: "首次使用" })).toBeNull();
    const reopen = screen.getByRole("button", { name: "重新显示首次使用" });
    expect(reopen.closest("header")).not.toBeNull();
    expect(document.activeElement).toBe(reopen);
    cleanup(); qc.clear();
    setup({ path });
    const restored = await screen.findByRole("button", { name: "重新显示首次使用" });
    expect(screen.queryByRole("region", { name: "首次使用" })).toBeNull();
    fireEvent.click(restored);
    const reopened = await screen.findByRole("region", { name: "首次使用" });
    expect(document.activeElement).toBe(within(reopened).getByRole("button", { name: "暂时隐藏" }));
  });

  it("个人模式不要求成员或模型；可隐藏重开，隐藏偏好按账号隔离", async () => {
    const qc = setup();
    const guide = await screen.findByRole("region", { name: "首次使用" });
    expect(within(guide).queryByText("邀请并确认项目成员")).toBeNull();
    expect(within(guide).getByText("人工操作无需配置模型。助手与外部客户端可在之后接入。")).toBeTruthy();
    fireEvent.click(within(guide).getByRole("button", { name: "暂时隐藏" }));
    expect(screen.queryByRole("region", { name: "首次使用" })).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "重新显示首次使用" }));
    await screen.findByRole("region", { name: "首次使用" });
    fireEvent.click(screen.getByRole("button", { name: "暂时隐藏" }));
    await act(async () => { qc.setQueryData(["actor"], { ...actor, memberId: "guide-b", username: "guide-b" }); });
    await screen.findByRole("region", { name: "首次使用" });
    fireEvent.click(screen.getByRole("button", { name: "团队" , exact: true }));
    expect(screen.getByText("邀请并确认项目成员")).toBeTruthy();
  });

  it("完成依据来自实际项目计数，导入入口要求明确选择项目", async () => {
    setup({ hasProject: true });
    const guide = await screen.findByRole("region", { name: "首次使用" });
    await waitFor(() => expect(within(guide).getAllByText("已确认")).toHaveLength(2));
    expect(within(guide).queryByRole("link", { name: "导入已有文件" })).toBeNull();
    fireEvent.click(await within(guide).findByLabelText("选择操作项目"));
    fireEvent.click(await screen.findByRole("option", { name: "DEMO · 已有项目" }));
    expect(within(guide).getByRole("link", { name: "导入已有文件" }).getAttribute("href"))
      .toBe("/projects/05000000-0000-4000-8000-000000000003/import");
  });

  it("项目查询失败显示结果未知，不宣称项目为空或已完成", async () => {
    setup({ failed: true });
    const guide = await screen.findByRole("region", { name: "首次使用" });
    await screen.findByText("项目读取失败");
    expect(within(guide).getAllByText("结果未知")).toHaveLength(2);
    expect(within(guide).queryByText("已确认")).toBeNull();
    expect(within(guide).queryByText("待开始")).toBeNull();
  });
  it("列表分页未读全且当前页工作项为零时，首项状态仍为未知", async () => {
    setup({ hasProject: true, workItemCount: 0, total: 21 });
    const guide = await screen.findByRole("region", { name: "首次使用" });
    await waitFor(() => expect(within(guide).getAllByText("已确认")).toHaveLength(1));
    expect(within(guide).getByText("结果未知")).toBeTruthy();
    expect(within(guide).queryByText("待开始")).toBeNull();
  });

  it("项目成员失效机制刷新团队状态，移除队友后不保留旧完成事实", async () => {
    const qc = setup({ hasProject: true, memberCount: 2 });
    const guide = await screen.findByRole("region", { name: "首次使用" });
    fireEvent.click(within(guide).getByRole("button", { name: "团队", exact: true }));
    fireEvent.click(await within(guide).findByLabelText("选择操作项目"));
    fireEvent.click(await screen.findByRole("option", { name: "DEMO · 已有项目" }));
    await waitFor(() => expect(within(guide).getAllByText("已确认")).toHaveLength(3));
    qc.setMemberCount(1);
    await act(async () => { await qc.invalidateQueries({ queryKey: ["project-members", project.id] }); });
    await waitFor(() => expect(within(guide).getAllByText("已确认")).toHaveLength(2));
    expect(within(guide).getByText("待开始")).toBeTruthy();
  });

});

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { createMemoryHistory, RouterProvider } from "@tanstack/react-router";
import { makeRouter } from "../src/client/router.tsx";
import { setLocale } from "../src/client/i18n/index.ts";

const projectId = "05000000-0000-4000-8000-000000000003";
const actor = {
  memberId: "m1", username: "demo", name: "管理员", permissions: ["project:create"],
  dataScopes: [{ scopeType: "ORG", scopeId: null }], mustChangePassword: false,
  locale: "zh-CN", timezone: "Asia/Shanghai",
};
const createdProject = {
  id: projectId, key: "NEWP", name: "新项目", description: null, lead: null,
  status: null, archivedAt: null, workItemCount: 1,
  createdAt: "2026-12-06T00:00:00.000Z", updatedAt: "2026-12-06T00:00:00.000Z",
};
beforeEach(() => setLocale("zh-CN"));
afterEach(() => { cleanup(); vi.unstubAllGlobals(); setLocale("zh-CN"); });

function setup(unknown = false) {
  let created = false;
  let writes = 0;
  vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const path = new URL(String(input)).pathname;
    const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), {
      status, headers: { "content-type": "application/json" },
    });
    if (path === "/api/v1/auth/me") return json(actor);
    if (path === "/api/v1/setup/state") return json({ initialized: true });
    if (path === "/api/v1/project-templates") return json({ templates: [{ id: "template", name: "示例模板", isBuiltin: false }] });
    if (path === "/api/v1/departments") return json({ departments: [] });
    if (path === "/api/v1/projects/from-template" && init?.method === "POST") {
      writes++; created = true;
      if (unknown) throw new TypeError("网络中断");
      return json({ project: createdProject, applied: { milestones: 0, iterations: 0, workItems: 1 },
        failures: [{ kind: "workItem", name: "待核对工作项", error: "提交后回读失败" }] });
    }
    if (path === "/api/v1/projects") return json({ items: created ? [createdProject] : [], total: created ? 1 : 0 });
    if (path === "/api/v1/notifications") return json({ items: [], unreadCount: 0 });
    if (path === "/api/v1/presence") return json({ online: [], count: 0 });
    return json({}, 404);
  }));
  const router = makeRouter(createMemoryHistory({ initialEntries: ["/projects"] }));
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  render(<QueryClientProvider client={qc}>{/* @ts-expect-error 测试用 */}
    <RouterProvider router={router} />
  </QueryClientProvider>);
  return { writes: () => writes, qc };
}

async function createFromTemplate(doubleClick = false) {
  fireEvent.click(await screen.findByRole("button", { name: "新建项目", exact: true }));
  const dialog = await screen.findByRole("dialog");
  fireEvent.change(within(dialog).getByLabelText("项目标识"), { target: { value: "NEWP" } });
  fireEvent.change(within(dialog).getByLabelText("项目名称"), { target: { value: "新项目" } });
  fireEvent.click(within(dialog).getByLabelText("项目模板"));
  fireEvent.click(await screen.findByRole("option", { name: "示例模板" }));
  const submit = within(dialog).getByRole("button", { name: "创建", exact: true });
  fireEvent.click(submit);
  if (doubleClick) fireEvent.click(submit);
}

describe("模板创建的部分完成与未知结果", () => {
  it("展示部分完成、实际项目与失败项，不能把混合结果显示为全部成功", async () => {
    const state = setup();
    await createFromTemplate(true);
    await screen.findByText("模板部分完成");
    expect(screen.getByText("待核对工作项")).toBeTruthy();
    expect(screen.getByText("提交后回读失败")).toBeTruthy();
    expect(screen.getByRole("link", { name: "查看已创建项目" }).getAttribute("href")).toBe("/projects/" + projectId);
    expect(screen.queryByText("模板全部完成")).toBeNull();
    expect(state.writes()).toBe(1);
  });

  it("网络中断后先回读同标识项目，保持未知结果且不自动重提", async () => {
    const state = setup(true);
    await createFromTemplate();
    await screen.findByText("创建结果未知");
    expect((screen.getByRole("button", { name: "创建", exact: true }) as HTMLButtonElement).disabled).toBe(true);
    fireEvent.click(screen.getByRole("button", { name: "核对项目" }));
    await screen.findByText("发现相同标识的项目，请先核对内容。");
    expect(screen.getByRole("link", { name: "打开项目核对" }).getAttribute("href")).toBe("/projects/" + projectId);
    await waitFor(() => expect(state.writes()).toBe(1));
  });
  it("切换账号后不展示旧账号创建回执和草稿", async () => {
    const state = setup();
    await createFromTemplate();
    await screen.findByText("模板部分完成");
    await act(async () => { state.qc.setQueryData(["actor"], { ...actor, memberId: "m2", username: "second" }); });
    await waitFor(() => expect(screen.queryByText("模板部分完成")).toBeNull());
    expect(screen.queryByText("待核对工作项")).toBeNull();
  });

});

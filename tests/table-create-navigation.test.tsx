import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { createMemoryHistory, createRootRoute, createRoute, createRouter, Outlet, RouterProvider } from "@tanstack/react-router";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { TableViewPage } from "../src/client/routes/TableViewPage.tsx";
import { ActorContext, type Actor } from "../src/client/lib/actor.ts";
import { DialogHost } from "../src/client/components/Dialog.tsx";
import { setLocale } from "../src/client/i18n/index.ts";
import { parseTableSearch } from "../src/client/lib/work-item-table-search.ts";

const actor: Actor = { memberId: "m1", username: "demo", name: "测试", permissions: [], dataScopes: [],
  mustChangePassword: false, locale: "zh-CN", theme: null, timezone: "Asia/Shanghai" };
const clients: QueryClient[] = [];
const initialPath = "/projects/p1/table?page=3&sortBy=priority&type=TASK&priority=HIGH&milestoneId=ms1&iterationId=it1&releaseId=rel1&moduleId=mod1&fromPlan=iteration&fromArchived=true";
const scopeSearch = { type: "TASK", priority: "HIGH", milestoneId: "ms1", iterationId: "it1", releaseId: "rel1", moduleId: "mod1", fromPlan: "iteration", fromArchived: true };
const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });

beforeEach(() => {
  setLocale("zh-CN");
  vi.stubGlobal("matchMedia", () => ({ matches: false, addEventListener() {}, removeEventListener() {} }));
});
afterEach(() => { cleanup(); clients.splice(0).forEach(client => client.clear()); vi.unstubAllGlobals(); });

async function mount(failSave = false) {
  let created: Record<string, unknown> | null = null;
  let finishSave!: () => void;
  const saving = new Promise<void>(resolve => { finishSave = resolve; });
  vi.stubGlobal("fetch", async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = new URL(String(input), "http://localhost"), path = url.pathname;
    if (path === "/api/v1/projects/p1/work-items") {
      if (init?.method === "POST") {
        await saving;
        if (failSave) return json({ code: "VALIDATION_ERROR", message: "创建暂时失败" }, 422);
        created = { ...JSON.parse(String(init.body)), id: "created-item", key: "TEST-101", number: 101,
          projectId: "p1", version: 1, statusName: "待办", statusKey: "TODO", statusCategory: "NOT_STARTED", reporterId: "m1" };
        return json(created, 201);
      }
      return json({ rows: created ? [created] : [], total: created ? 1 : 0, page: Number(url.searchParams.get("page")), pageSize: 20 });
    }
    if (path === "/api/v1/projects/p1") return json({ id: "p1", key: "TEST", name: "表格新建测试" });
    if (path === "/api/v1/work-items/created-item") return json(created);
    const plan = /\/projects\/p1\/(milestones|iterations|releases|modules)$/u.exec(path)?.[1];
    if (plan) {
      const id = { milestones: "ms1", iterations: "it1", releases: "rel1", modules: "mod1" }[plan];
      return json([{ id, projectId: "p1", name: `${plan}计划`, archivedAt: null, completedAt: null }]);
    }
    if (path === "/api/v1/saved-views" || path.endsWith("/comments")) return json([]);
    return json({ columns: [], members: [], rows: [], links: [], children: [], approvals: [], sla: null, items: [],
      watchers: [], transfers: [], collaborators: [], logs: [], total: 0, updates: [], attachments: [], relations: [], evidence: [] });
  });
  const root = createRootRoute({ component: () => <><Outlet /><DialogHost /></> });
  const app = createRoute({ getParentRoute: () => root, id: "_app", component: Outlet });
  const table = createRoute({ getParentRoute: () => app, path: "/projects/$projectId/table", validateSearch: parseTableSearch, component: TableViewPage });
  const home = createRoute({ getParentRoute: () => root, path: "/home", component: () => <h1>已离开表格</h1> });
  const router = createRouter({ routeTree: root.addChildren([app.addChildren([table]), home]), history: createMemoryHistory({ initialEntries: [initialPath] }) });
  const client = new QueryClient({ defaultOptions: { queries: { retry: false }, mutations: { retry: false } } }); clients.push(client);
  render(<ActorContext.Provider value={actor}><QueryClientProvider client={client}>{/* @ts-expect-error 隔离路由测试 */}<RouterProvider router={router} /></QueryClientProvider></ActorContext.Provider>);
  fireEvent.click(await screen.findByRole("button", { name: "新建工作项", exact: true }));
  const editor = await screen.findByRole("dialog", { name: "新建工作项", exact: true });
  fireEvent.change(within(editor).getByRole("textbox", { name: /标题/u }), { target: { value: "保存后自动打开详情" } });
  await waitFor(() => expect((within(editor).getByRole("button", { name: "创建", exact: true }) as HTMLButtonElement).disabled).toBe(false));
  return { router, editor, submit: async () => {
    fireEvent.click(within(editor).getByRole("button", { name: "创建", exact: true }));
    await waitFor(() => expect((within(editor).getByRole("button", { name: "创建", exact: true }) as HTMLButtonElement).disabled).toBe(true));
    finishSave();
  } };
}

it("表格创建成功立即打开目标详情，保留计划范围和筛选并重置分页排序", async () => {
  const { router, submit } = await mount();
  await submit();
  await waitFor(() => expect(router.state.location.search).toEqual({ ...scopeSearch, sortDir: "desc", item: "created-item" }));
  const detail = await screen.findByRole("dialog", { name: "TEST-101", exact: true });
  expect(within(detail).getByRole("heading", { name: "保存后自动打开详情" })).toBeTruthy();
  expect(within(detail).getByRole("button", { name: "编辑工作项", exact: true })).toBeTruthy();
  await waitFor(() => expect(screen.queryByRole("dialog", { name: "新建工作项", exact: true })).toBeNull());
  expect(screen.queryByText("有未保存的修改。确认放弃修改并关闭？")).toBeNull();
});

it.each([
  { state: "未保存", failSave: false },
  { state: "保存失败", failSave: true },
])("新建草稿$state时离开仍受保护，取消保留输入且不打开详情", async ({ failSave }) => {
  const { router, editor, submit } = await mount(failSave);
  if (failSave) {
    await submit();
    await screen.findByText("创建暂时失败");
    await waitFor(() => expect((within(editor).getByRole("button", { name: "创建", exact: true }) as HTMLButtonElement).disabled).toBe(false));
  }
  act(() => { void router.navigate({ to: "/home" }); });
  await screen.findByText("有未保存的修改。确认放弃修改并关闭？");
  fireEvent.click(within(screen.getByRole("dialog", { name: "有未保存的修改。确认放弃修改并关闭？", exact: true })).getByRole("button", { name: "取消", exact: true }));
  await waitFor(() => expect(screen.queryByText("有未保存的修改。确认放弃修改并关闭？")).toBeNull());
  expect(router.state.location.pathname).toBe("/projects/p1/table");
  expect(router.state.location.search).toEqual({ ...scopeSearch, page: 3, sortBy: "priority" });
  expect((within(editor).getByRole("textbox", { name: /标题/u }) as HTMLInputElement).value).toBe("保存后自动打开详情");
  expect(screen.queryByRole("dialog", { name: "TEST-101", exact: true })).toBeNull();
});

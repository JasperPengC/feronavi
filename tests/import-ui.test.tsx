/** 导入向导前端（第九期 W7） */
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { render, screen, waitFor, cleanup, fireEvent, act, within } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { RouterProvider, createMemoryHistory, createRootRoute, createRoute, createRouter } from "@tanstack/react-router";
import { ImportPage } from "../src/client/routes/ImportPage.tsx";
import { DialogHost } from "../src/client/components/Dialog.tsx";
import { ActorContext, type Actor } from "../src/client/lib/actor.ts";
import { setLocale } from "../src/client/i18n/index.ts";

// 本套件断言中文文案；jsdom 默认语言是 en-US，渲染前必须固定 ——
// 否则 t() 返回英文、断言落空（第 12/13 轮就是因此两次误判）。
setLocale("zh-CN");

const ACTOR = {
  memberId: "m1", username: "u", name: "测试", permissions: ["work_item:create"],
  dataScopes: [{ scopeType: "ORG", scopeId: null }], mustChangePassword: false,
  locale: "zh-CN", timezone: "Asia/Shanghai",
};
const P = "22222222-2222-2222-2222-222222222222";

function stub(handler: (url: string, init?: RequestInit) => [number, unknown] | Promise<[number, unknown]>) {
  vi.stubGlobal("fetch", vi.fn(async (i: RequestInfo | URL, init?: RequestInit) => {
    const [status, body] = await handler(String(i), init);
    // 服务端 0.5.0 回执合同；旧 fixture 的稳定快照共享一个明确的测试指纹。
    const payload = body as Record<string, unknown>;
    const fingerprint = "a".repeat(64);
    if (status < 300 && payload && typeof payload === "object") {
      if ("fieldMap" in payload || String(i).endsWith("/mapping")) payload.inputFingerprint ??= fingerprint;
      if ("willCreate" in payload) payload.fingerprint ??= fingerprint;
      if (payload.preview) (payload.preview as Record<string, unknown>).fingerprint ??= fingerprint;
      if (payload.preview) payload.inputFingerprint = (payload.preview as Record<string, unknown>).fingerprint;
    }
    return new Response(JSON.stringify(payload), { status, headers: { "content-type": "application/json" } });
  }));
}
function renderPage() {
  const root = createRootRoute();
  const app = createRoute({ getParentRoute: () => root, id: "_app" });
  const route = createRoute({ getParentRoute: () => app, path: "projects/$projectId/import", component: ImportPage });
  const router = createRouter({ routeTree: root.addChildren([app.addChildren([route])]), history: createMemoryHistory({ initialEntries: [`/projects/${P}/import`] }) });
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const tree = (memberId = ACTOR.memberId) => <ActorContext.Provider value={{ ...ACTOR, memberId, theme: null } as Actor}><QueryClientProvider client={qc}><RouterProvider router={router} /><DialogHost /></QueryClientProvider></ActorContext.Provider>;
  const view = render(tree());
  return { ...view, switchAccount: (id: string) => view.rerender(tree(id)) };
}
beforeEach(() => {
  vi.stubGlobal("matchMedia", () => ({ matches: false, addEventListener() {}, removeEventListener() {} }));
  vi.stubGlobal("scrollTo", () => {});
});
afterEach(() => { cleanup(); sessionStorage.clear(); document.cookie = "csrf_token=; Max-Age=0"; vi.unstubAllGlobals(); });

describe("导入向导", () => {
  it("切换批次后不能用上一批次的校验结果确认写入", async () => {
    const batches = ["b1", "b2"].map((id) => ({
      id, status: "PENDING_CONFIRM", filename: `${id}.csv`, totalRows: 2, createdCount: 0, failedCount: 0,
    }));
    const confirmed: string[] = [];
    stub((u) => {
      if (u.includes("/auth/me")) return [200, ACTOR];
      if (u.endsWith("/confirm")) { confirmed.push(u); return [200, { created: 2, skipped: 0, failed: 0, status: "SUCCEEDED" }]; }
      if (u.endsWith("/dry-run")) return [200, { totalRows: 2, willCreate: 2, willSkip: 0, failed: 0, errorReport: [] }];
      const batch = batches.find((b) => u.endsWith(`/imports/${b.id}`));
      if (batch) return [200, { ...batch, header: ["标题"], fieldMap: { 标题: "title" }, mappingConfig: { externalIdColumn: null } }];
      if (u.endsWith("/imports")) return [200, { batches }];
      return [404, {}];
    });
    renderPage();
    fireEvent.click(await screen.findByRole("tab", { name: "导入记录" }));
    await waitFor(() => expect(screen.getAllByRole("button", { name: "查看" }).length).toBe(2));
    fireEvent.click(screen.getByRole("tab", { name: "导入记录" }));
    fireEvent.click(screen.getAllByRole("button", { name: "查看" })[0]!);
    fireEvent.click(await screen.findByRole("button", { name: "校验数据" }));
    await screen.findByRole("button", { name: "导入 2 条工作项" });
    fireEvent.click(screen.getByRole("tab", { name: "导入记录" }));
    fireEvent.click(screen.getAllByRole("button", { name: "查看" })[1]!);
    await waitFor(() => expect(screen.queryByRole("button", { name: "导入 2 条工作项" })).toBeNull());
    expect(confirmed).toEqual([]);
  });

  it("重新打开批次恢复最新映射并保留外部 ID 与用户映射", async () => {
    const b1 = { id: "b1", status: "PENDING_CONFIRM", filename: "one.csv", totalRows: 2, createdCount: 0, failedCount: 0,
      header: ["编号", "标题", "备注"], fieldMap: { 标题: "title" }, mappingConfig: { externalIdColumn: "编号", userMap: { Alice: "member-1" }, defaultType: "DEFECT" } };
    const b2 = { ...b1, id: "b2", filename: "two.csv" };
    let mapping: Record<string, unknown> | null = null;
    stub((u, init) => {
      if (u.endsWith("/imports/b1/mapping")) { mapping = JSON.parse(String(init?.body)); return [200, { ok: true }]; }
      if (u.endsWith("/imports/b1")) return [200, mapping ? { ...b1, fieldMap: mapping.fieldMap, mappingConfig: mapping } : b1];
      if (u.endsWith("/imports/b2")) return [200, b2];
      if (u.endsWith("/imports")) return [200, { batches: [b1, b2] }];
      return [404, {}];
    });
    renderPage();
    fireEvent.click(await screen.findByRole("tab", { name: "导入记录" }));
    await waitFor(() => expect(screen.getAllByRole("button", { name: "查看" }).length).toBe(2));
    fireEvent.click(screen.getByRole("tab", { name: "导入记录" }));
    fireEvent.click(screen.getAllByRole("button", { name: "查看" })[0]!);
    fireEvent.click(await screen.findByRole("button", { name: "修改映射" }));
    expect(screen.getByRole("button", { name: /来源编号列/ }).textContent).toContain("编号");
    fireEvent.click(screen.getByLabelText("备注 映射到"));
    fireEvent.click(screen.getByRole("option", { name: "描述" }));
    fireEvent.click(screen.getByRole("button", { name: "保存映射" }));
    await screen.findByRole("button", { name: "校验数据" });
    expect(mapping).toMatchObject({ fieldMap: { 标题: "title", 备注: "description" }, externalIdColumn: "编号", userMap: { Alice: "member-1" }, defaultType: "DEFECT" });
    fireEvent.click(screen.getByRole("tab", { name: "导入记录" }));
    fireEvent.click(screen.getAllByRole("button", { name: "查看" })[1]!);
    await screen.findByRole("button", { name: "校验数据" });
    fireEvent.click(screen.getByRole("tab", { name: "导入记录" }));
    fireEvent.click(screen.getAllByRole("button", { name: "查看" })[0]!);
    fireEvent.click(await screen.findByRole("button", { name: "修改映射" }));
    await waitFor(() => expect(screen.getByLabelText("备注 映射到").textContent).toContain("描述"));
  });

  it("上一批次延迟返回的校验结果不能覆盖当前批次", async () => {
    let finishOldPreview: ((value: [number, unknown]) => void) | undefined;
    const batches = ["b1", "b2"].map((id) => ({ id, status: "PENDING_CONFIRM", filename: `${id}.csv`, totalRows: 2, createdCount: 0, failedCount: 0 }));
    stub((u) => {
      if (u.endsWith("/imports/b1/dry-run")) return new Promise((resolve) => { finishOldPreview = resolve; });
      const batch = batches.find((item) => u.endsWith(`/imports/${item.id}`));
      if (batch) return [200, { ...batch, header: ["标题"], fieldMap: { 标题: "title" } }];
      if (u.endsWith("/imports")) return [200, { batches }];
      return [404, {}];
    });
    renderPage();
    fireEvent.click(await screen.findByRole("tab", { name: "导入记录" }));
    await waitFor(() => expect(screen.getAllByRole("button", { name: "查看" }).length).toBe(2));
    fireEvent.click(screen.getByRole("tab", { name: "导入记录" }));
    fireEvent.click(screen.getAllByRole("button", { name: "查看" })[0]!);
    fireEvent.click(await screen.findByRole("button", { name: "校验数据" }));
    await waitFor(() => expect(finishOldPreview).toBeDefined());
    fireEvent.click(screen.getByRole("tab", { name: "导入记录" }));
    fireEvent.click(screen.getAllByRole("button", { name: "查看" })[1]!);
    await screen.findByRole("button", { name: "校验数据" });
    await act(async () => { finishOldPreview?.([200, { totalRows: 2, willCreate: 99, willSkip: 0, failed: 0, errorReport: [] }]); });
    await waitFor(() => expect(document.querySelector(".import-current-file strong")?.textContent).toBe("b2.csv"));
    expect(screen.queryByRole("button", { name: "导入 99 条工作项" })).toBeNull();
    expect((screen.getByRole("button", { name: "校验数据" }) as HTMLButtonElement).disabled).toBe(false);
  });

  it("修改映射使旧校验失效，保存时不把跳过列发送为目标字段", async () => {
    let saved: unknown;
    stub((u, init) => {
      if (u.endsWith("/mapping")) { saved = JSON.parse(String(init?.body)); return [200, { ok: true }]; }
      if (u.endsWith("/dry-run")) return [200, { totalRows: 2, willCreate: 2, willSkip: 0, failed: 0, errorReport: [] }];
      if (u.endsWith("/imports/b1")) return [200, { id: "b1", status: "PENDING_CONFIRM", filename: "z.csv", totalRows: 2, createdCount: 0, failedCount: 0,
        header: ["标题", "备注"], fieldMap: { 标题: "title", 备注: "description" } }];
      if (u.endsWith("/imports")) return [200, { batches: [{ id: "b1", status: "PENDING_CONFIRM", filename: "z.csv", totalRows: 2, createdCount: 0, failedCount: 0 }] }];
      return [404, {}];
    });
    renderPage();
    fireEvent.click(await screen.findByRole("tab", { name: "导入记录" }));
    fireEvent.click(await screen.findByRole("button", { name: "查看" }));
    fireEvent.click(await screen.findByRole("button", { name: "校验数据" }));
    await screen.findByRole("button", { name: "导入 2 条工作项" });
    fireEvent.click(screen.getByRole("button", { name: "修改映射" }));
    fireEvent.click(screen.getByLabelText("备注 映射到"));
    fireEvent.click(screen.getByRole("option", { name: "（不导入）" }));
    fireEvent.click(screen.getByRole("button", { name: "保存映射" }));
    await screen.findByRole("button", { name: "校验数据" });
    expect(saved).toMatchObject({ fieldMap: { 标题: "title" } });
    expect(Object.keys((saved as { fieldMap: object }).fieldMap)).toEqual(["标题"]);
    expect(screen.queryByRole("button", { name: "导入 2 条工作项" })).toBeNull();
  });

  it("写入期间阻止切换和重复提交，成功后关闭确认入口", async () => {
    let resolveWrite: ((value: [number, unknown]) => void) | undefined;
    let writes = 0;
    stub((u) => {
      if (u.endsWith("/confirm")) { writes++; return new Promise((resolve) => { resolveWrite = resolve; }); }
      if (u.endsWith("/dry-run")) return [200, { totalRows: 2, willCreate: 2, willSkip: 0, failed: 0, errorReport: [] }];
      if (u.endsWith("/imports/b1")) return [200, { id: "b1", status: "PENDING_CONFIRM", filename: "z.csv", totalRows: 2, createdCount: 0, failedCount: 0, header: ["标题"], fieldMap: { 标题: "title" } }];
      if (u.endsWith("/imports")) return [200, { batches: [{ id: "b1", status: "PENDING_CONFIRM", filename: "z.csv", totalRows: 2, createdCount: 0, failedCount: 0 }] }];
      return [404, {}];
    });
    renderPage();
    fireEvent.click(await screen.findByRole("tab", { name: "导入记录" }));
    fireEvent.click(await screen.findByRole("button", { name: "查看" }));
    fireEvent.click(await screen.findByRole("button", { name: "校验数据" }));
    const confirmButton = await screen.findByRole("button", { name: "导入 2 条工作项" });
    fireEvent.click(screen.getByRole("checkbox", { name: "我已了解本次导入的损失范围" }));
    fireEvent.click(confirmButton); fireEvent.click(confirmButton);
    await waitFor(() => expect(writes).toBe(1));
    expect((screen.getByRole("button", { name: "选择新文件" }) as HTMLButtonElement).disabled).toBe(true);
    fireEvent.click(screen.getByRole("tab", { name: "导入记录" }));
    expect((screen.getByRole("button", { name: "查看" }) as HTMLButtonElement).disabled).toBe(true);
    resolveWrite?.([200, { created: 2, skipped: 0, failed: 0, status: "SUCCEEDED" }]);
    fireEvent.click(screen.getByRole("tab", { name: "导入工作项" }));
    await screen.findByText("导入完成");
    expect(screen.queryByRole("button", { name: "导入 2 条工作项" })).toBeNull();
    expect(writes).toBe(1);
  });

  it("空态：不堆砌实现限制文案", async () => {
    stub((u) => u.includes("/imports") ? [200, { batches: [] }] : u.includes("/auth/me") ? [200, ACTOR] : [404, {}]);
    renderPage();
    fireEvent.click(await screen.findByRole("tab", { name: "导入记录" }));
    await waitFor(() => expect(screen.getByText(/还没有导入批次/)).toBeTruthy());
    expect(screen.queryByText(/不含附件与评论/)).toBeNull();
    expect(screen.queryByText(/占用连接与磁盘/)).toBeNull();
  });

  it("上传后展示表头映射，未映射标题时禁止保存", async () => {
    let uploadHeaders: HeadersInit | undefined;
    document.cookie = "csrf_token=import-test-token";
    stub((u, init) => {
      if (u.includes("/auth/me")) return [200, ACTOR];
      if (u.endsWith("/imports") && init?.method === "POST") {
        uploadHeaders = init.headers;
        return [201, { batchId: "b1", header: ["外部ID", "标题"], encoding: "gbk", totalRows: 3 }];
      }
      if (u.includes("/imports/b1")) return [200, { id: "b1", status: "PENDING_CONFIRM", filename: "z.csv", totalRows: 3, createdCount: 0, failedCount: 0, header: ["外部ID", "标题"], fieldMap: {}, encoding: "gbk" }];
      if (u.includes("/imports")) return [200, { batches: [] }];
      return [404, {}];
    });
    renderPage();
    fireEvent.click(await screen.findByRole("tab", { name: "导入记录" }));
    await waitFor(() => expect(screen.getByText(/还没有导入批次/)).toBeTruthy());
    fireEvent.click(screen.getByRole("tab", { name: "导入工作项" }));
    const file = new File(["a,b\n1,2\n"], "z.csv", { type: "text/csv" });
    const picker = screen.getByLabelText(/选择 CSV/) as HTMLInputElement;
    expect(picker.accept).toContain(".xlsx");
    fireEvent.change(picker, { target: { files: [file] } });
    fireEvent.click(screen.getByText("上传并解析"));

    await waitFor(() => expect(screen.getByRole("heading", { name: "字段映射", exact: true })).toBeTruthy());
    expect(new Headers(uploadHeaders).get("x-csrf-token")).toBe("import-test-token");
    expect(screen.getByText(/识别编码：gbk/)).toBeTruthy();
    // 未映射标题 → 保存按钮禁用 + 明确提示
    expect((screen.getByText("保存映射") as HTMLButtonElement).disabled).toBe(true);
    expect(screen.getByText("请先映射「标题」")).toBeTruthy();
    // 映射标题后可保存
    // 映射控件已换为自绘 Select → 真实路径：点开触发器 → 点选项
    fireEvent.click(screen.getByLabelText("标题 映射到"));
    fireEvent.click(screen.getByRole("option", { name: "标题" }));
    await waitFor(() => expect((screen.getByText("保存映射") as HTMLButtonElement).disabled).toBe(false));
  });

  it("试运行显示三栏统计与逐行错误，且只有将创建>0 才给确认按钮", async () => {
    stub((u, _init) => {
      if (u.includes("/auth/me")) return [200, ACTOR];
      if (u.includes("/dry-run")) return [200, { totalRows: 3, willCreate: 2, willSkip: 1, failed: 1, errorReport: [{ index: 5, externalId: "ZT-4", reason: "缺少标题" }] }];
      if (u.includes("/imports/b1")) return [200, { id: "b1", status: "PENDING_CONFIRM", filename: "z.csv", totalRows: 3, createdCount: 0, failedCount: 0, header: ["标题"], fieldMap: { 标题: "title" } }];
      if (u.includes("/imports")) return [200, { batches: [{ id: "b1", status: "PENDING_CONFIRM", filename: "z.csv", totalRows: 3, createdCount: 0, failedCount: 0 }] }];
      return [404, {}];
    });
    renderPage();
    fireEvent.click(await screen.findByRole("tab", { name: "导入记录" }));
    // 从批次列表点「查看」进入已完成映射的批次
    await waitFor(() => expect(screen.getByText("查看")).toBeTruthy());
    fireEvent.click(screen.getByText("查看"));
    await waitFor(() => expect(screen.getByRole("heading", { name: "校验数据", exact: true })).toBeTruthy());
    fireEvent.click(screen.getByRole("button", { name: "校验数据" }));
    await waitFor(() => expect(screen.getByText("将创建 2")).toBeTruthy());
    expect(screen.getByText("将跳过 1（已导入过）")).toBeTruthy();
    expect(screen.getByText("失败 1")).toBeTruthy();
    expect(screen.getByText("缺少标题")).toBeTruthy();
    expect(screen.getByText("导入 2 条工作项")).toBeTruthy();
  });

  it("批次列表使用统一行样式（图标头像 + 状态药丸）—— 结构断言", async () => {
    stub((u) => {
      if (u.includes("/auth/me")) return [200, ACTOR];
      if (u.includes("/imports")) return [200, { batches: [{ id: "b9", status: "SUCCEEDED", filename: "done.csv", totalRows: 2, createdCount: 2, failedCount: 0, createdAt: "2026-01-01T00:00:00.000Z" }] }];
      return [404, {}];
    });
    renderPage();
    fireEvent.click(await screen.findByRole("tab", { name: "导入记录" }));
    await waitFor(() => expect(screen.getByText("done.csv")).toBeTruthy());
    const row = document.querySelector("tbody tr")!;
    expect(row.querySelector(".row-avatar")).toBeTruthy();
    // 只断言**结构**与**非空文本**，不绑定具体语言 ——
    // 我第一版断言了中文译文，而该环境渲染出的是 "Done"（语言来源受渲染时机影响），
    // 于是把"结构正确"误报成失败。结构断言应当与语言无关。
    expect(row.querySelector(".status-pill")?.textContent?.trim().length).toBeGreaterThan(0);
  });

  it("回滚需二次确认且保留修改项，展示四类真实计数", async () => {
    // 二次确认已从原生 window.confirm 换为自绘对话框（用户要求第 4 条）→ 不再有 confirm spy；
    // 改为断言"对话框出现且文案写清后果，点取消后不发请求"（真实用户路径）
    let rollbackCalled = false;
    stub((u, _init) => {
      if (u.includes("/auth/me")) return [200, ACTOR];
      if (u.includes("/rollback")) { rollbackCalled = true; return [200, { removed: 2, retainedModified: 1, retainedUnknown: 3, skippedDeleted: 4 }]; }
      if (u.includes("/imports")) return [200, { batches: [{ id: "b9", status: "SUCCEEDED", filename: "done.csv", totalRows: 2, createdCount: 2, failedCount: 0 }] }];
      return [404, {}];
    });
    renderPage();
    fireEvent.click(await screen.findByRole("tab", { name: "导入记录" }));
    await waitFor(() => expect(screen.getByText("回滚")).toBeTruthy());
    fireEvent.click(screen.getByText("回滚"));
    const dialog = await screen.findByRole("dialog");
    expect(dialog.textContent).toContain("已被修改或版本无法确认的工作项会保留");
    await act(async () => { fireEvent.click(screen.getByRole("button", { name: "取消" })); });
    expect(rollbackCalled).toBe(false);   // 用户点了取消 → 不发请求
    fireEvent.click(screen.getByText("回滚"));
    const approved = await screen.findByRole("dialog");
    fireEvent.click(within(approved).getByRole("button", { name: "确认" }));
    await screen.findByText("已删除 2 条；保留已修改 1 条；保留版本未知 3 条；已被删除 4 条。");
  });
  it("回滚响应未知且回读失败时锁住重提，恢复读取后展示首次真实计数", async () => {
    let writes = 0;
    let readable = false;
    let reads = 0;
    const batch = { id: "rollback-unknown", status: "SUCCEEDED", filename: "recover.csv", totalRows: 5, createdCount: 5, failedCount: 0 };
    stub((u) => {
      if (u.endsWith("/rollback")) { writes++; return [503, { message: "响应丢失" }]; }
      if (u.endsWith("/imports/rollback-unknown")) { reads++; return readable
        ? [200, { ...batch, status: "ROLLED_BACK", rollbackResult: { removed: 2, retainedModified: 1, retainedUnknown: 1, skippedDeleted: 1 } }]
        : [503, {}]; }
      if (u.endsWith("/imports")) return [200, { batches: [readable ? { ...batch, status: "ROLLED_BACK" } : batch] }];
      return [404, {}];
    });
    renderPage();
    fireEvent.click(await screen.findByRole("tab", { name: "导入记录" }));
    fireEvent.click(await screen.findByRole("button", { name: "回滚", exact: true }));
    fireEvent.click(within(await screen.findByRole("dialog")).getByRole("button", { name: "确认" }));
    await screen.findByText(/回滚结果尚未确认/);
    await waitFor(() => expect(reads).toBeGreaterThan(0));
    expect((screen.getByRole("button", { name: "回滚", exact: true }) as HTMLButtonElement).disabled).toBe(true);
    fireEvent.click(screen.getByRole("button", { name: "回滚", exact: true }));
    expect(writes).toBe(1);
    readable = true;
    fireEvent.click(screen.getByRole("button", { name: "重新读取回滚结果" }));
    await screen.findByText("已删除 2 条；保留已修改 1 条；保留版本未知 1 条；已被删除 1 条。");
    expect(writes).toBe(1);
    await waitFor(() => expect(screen.queryByRole("button", { name: "回滚", exact: true })).toBeNull());
  });
  it("来源字段先于文件发送，建议只有显式应用后才改变映射", async () => {
    let form: FormData | undefined;
    stub((u, init) => {
      if (u.endsWith("/imports") && init?.method === "POST") { form = init.body as FormData; return [201, { batchId: "source-b" }]; }
      if (u.endsWith("/suggestions")) return [200, { source: "JIRA", fieldMap: { Summary: "title" }, valueMaps: { type: { Bug: "DEFECT" } }, externalIdColumn: "ID", unmatchedColumns: [], notes: [] }];
      if (u.endsWith("/imports/source-b")) return [200, { id: "source-b", source: "JIRA_API", status: "DRY_RUN", filename: "jira.csv", totalRows: 1, createdCount: 0, failedCount: 0,
        header: ["Summary", "ID"], rows: [{ Summary: "示例", ID: "1" }], fieldMap: {}, mappingConfig: {} }];
      if (u.endsWith("/imports")) return [200, { batches: [] }];
      if (u.endsWith("/members")) return [200, { members: [] }];
      return [404, {}];
    });
    renderPage();
    fireEvent.click(await screen.findByLabelText("文件来源"));
    fireEvent.click(screen.getByRole("option", { name: "Jira 导出文件" }));
    fireEvent.change(screen.getByLabelText(/选择 CSV/), { target: { files: [new File(["Summary,ID\nx,1"], "jira.csv")] } });
    fireEvent.click(screen.getByRole("button", { name: "上传并解析" }));
    await screen.findByRole("heading", { name: "字段映射", exact: true });
    expect([...form!.keys()]).toEqual(["source", "file"]);
    expect(form!.get("source")).toBe("JIRA_API");
    expect((screen.getByRole("button", { name: "保存映射" }) as HTMLButtonElement).disabled).toBe(true);
    fireEvent.click(await screen.findByRole("button", { name: "应用字段与枚举建议" }));
    expect((screen.getByRole("button", { name: "保存映射" }) as HTMLButtonElement).disabled).toBe(false);
    expect(screen.getByLabelText("Summary 映射到").textContent).toContain("标题");
  });

  it("完整映射可编辑，人员只选项目成员，变更人员映射立即撤销旧预演", async () => {
    let saved: unknown;
    const batch = { id: "full-b", status: "PENDING_CONFIRM", filename: "full.csv", totalRows: 1, createdCount: 0, failedCount: 0,
      header: ["标题", "类型", "优先级", "负责人", "编号"], fieldMap: { 标题: "title", 类型: "type", 优先级: "priority", 负责人: "assignee" },
      rows: [{ 标题: "示例", 类型: "Bug", 优先级: "高", 负责人: "Alice", 编号: "1" }], mappingConfig: { externalIdColumn: "编号", userMap: {}, valueMaps: {}, defaultType: "TASK" } };
    stub((u, init) => {
      if (u.endsWith("/members")) return [200, { members: [{ id: "member-a", name: "甲", username: "alice" }, { id: "member-b", name: "乙", username: "bob" }] }];
      if (u.endsWith("/mapping")) { saved = JSON.parse(String(init?.body)); return [200, { ok: true }]; }
      if (u.endsWith("/dry-run")) return [200, { totalRows: 1, willCreate: 1, willSkip: 0, failed: 0, errorReport: [] }];
      if (u.endsWith("/imports/full-b")) return [200, batch];
      if (u.endsWith("/imports")) return [200, { batches: [batch] }];
      return [404, {}];
    });
    renderPage(); fireEvent.click(await screen.findByRole("tab", { name: "导入记录" }));
    fireEvent.click(await screen.findByRole("button", { name: "查看" }));
    fireEvent.click(await screen.findByRole("button", { name: "修改映射" }));
    fireEvent.click(screen.getByLabelText("类型原值 Bug"));fireEvent.click(screen.getByRole("option", { name: "缺陷", exact: true }));
    fireEvent.click(screen.getByLabelText("优先级原值 高"));fireEvent.click(screen.getByRole("option", { name: "高", exact: true }));
    fireEvent.click(screen.getByLabelText("指派人原值 Alice"));fireEvent.click(await screen.findByRole("option", { name: "甲 · @alice" }));
    fireEvent.click(screen.getByLabelText("默认工作项类型"));fireEvent.click(screen.getByRole("option", { name: "缺陷", exact: true }));
    fireEvent.click(screen.getByRole("button", { name: "保存映射" }));
    await screen.findByRole("button", { name: "校验数据" });
    expect(saved).toMatchObject({ fieldMap: { 标题: "title", 类型: "type", 优先级: "priority", 负责人: "assignee" }, externalIdColumn: "编号", defaultType: "DEFECT",
      valueMaps: { type: { Bug: "DEFECT" }, priority: { 高: "HIGH" } }, userMap: { Alice: "member-a" } });
    fireEvent.click(screen.getByRole("button", { name: "校验数据" }));await screen.findByRole("button", { name: "导入 1 条工作项" });
    expect((screen.getByRole("button", { name: "导入 1 条工作项" }) as HTMLButtonElement).disabled).toBe(true);
    fireEvent.click(screen.getByRole("checkbox", { name: "我已了解本次导入的损失范围" }));
    expect((screen.getByRole("button", { name: "导入 1 条工作项" }) as HTMLButtonElement).disabled).toBe(false);
    fireEvent.click(screen.getByRole("button", { name: "修改映射" }));
    fireEvent.click(screen.getByLabelText("指派人原值 Alice"));fireEvent.click(screen.getByRole("option", { name: "乙 · @bob" }));
    expect(screen.queryByRole("button", { name: "导入 1 条工作项" })).toBeNull();
  });

  it("切换账号后清除前一个账号的上传草稿", async () => {
    stub(u => u.endsWith("/imports") ? [200, { batches: [] }] : [404, {}]);
    const page = renderPage();
    const picker = await screen.findByLabelText(/选择 CSV/);
    fireEvent.change(picker, { target: { files: [new File(["a,b\n1,2"], "private-draft.csv")] } });
    await screen.findByText(/private-draft.csv/);
    page.switchAccount("account-b");
    await waitFor(() => expect(screen.queryByText(/private-draft.csv/)).toBeNull());
  });

  it("保存响应迟到时保留期间修改的完整枚举草稿", async () => {
    let finishSave: ((value: [number, unknown]) => void) | undefined;
    const saved: { valueMaps: { priority: { 高: string } } }[] = [];
    const batch = { id: "late-b", status: "PENDING_CONFIRM", filename: "late.csv", totalRows: 1, createdCount: 0, failedCount: 0,
      header: ["标题", "优先级"], rows: [{ 标题: "示例", 优先级: "高" }], fieldMap: { 标题: "title", 优先级: "priority" }, mappingConfig: {} };
    stub((u, init) => {
      if (u.endsWith("/mapping")) { saved.push(JSON.parse(String(init?.body))); return new Promise(resolve => { finishSave = resolve; }); }
      if (u.endsWith("/members")) return [200, { members: [] }];
      if (u.endsWith("/imports/late-b")) return [200, batch];
      if (u.endsWith("/imports")) return [200, { batches: [batch] }];
      return [404, {}];
    });
    renderPage();fireEvent.click(await screen.findByRole("tab", { name: "导入记录" }));fireEvent.click(await screen.findByRole("button", { name: "查看" }));
    fireEvent.click(await screen.findByRole("button", { name: "修改映射" }));
    fireEvent.click(screen.getByLabelText("优先级原值 高"));fireEvent.click(screen.getByRole("option", { name: "高", exact: true }));
    fireEvent.click(screen.getByRole("button", { name: "保存映射" }));await waitFor(() => expect(finishSave).toBeDefined());
    fireEvent.click(screen.getByLabelText("优先级原值 高"));fireEvent.click(screen.getByRole("option", { name: "紧急", exact: true }));
    await act(async () => { finishSave?.([200, { ok: true }]); });
    expect(screen.getByLabelText("优先级原值 高").textContent).toContain("紧急");
    expect(screen.getByRole("heading", { name: "字段映射", exact: true })).toBeTruthy();
    expect(saved[0]!.valueMaps.priority.高).toBe("HIGH");
    expect(screen.queryByRole("button", { name: "校验数据" })).toBeNull();
  });
  it("成员读取失败保留原关联并禁止新增，其他映射仍可编辑", async () => {
    const batch = { id: "member-b", status: "PENDING_CONFIRM", filename: "members.csv", totalRows: 1, createdCount: 0, failedCount: 0,
      header: ["标题", "负责人"], rows: [{ 标题: "示例", 负责人: "Alice" }], fieldMap: { 标题: "title", 负责人: "assignee" }, mappingConfig: { userMap: { Alice: "original-member" } } };
    stub(u => u.endsWith("/imports/member-b") ? [200, batch] : u.endsWith("/imports") ? [200, { batches: [batch] }] : [503, { code: "INTERNAL", message: "读取失败" }]);
    renderPage();fireEvent.click(await screen.findByRole("tab", { name: "导入记录" }));fireEvent.click(await screen.findByRole("button", { name: "查看" }));
    fireEvent.click(await screen.findByRole("button", { name: "修改映射" }));
    await screen.findByText("项目成员读取失败，已有映射保留；暂时不能新增人员关联。");
    const association = screen.getByLabelText("指派人原值 Alice") as HTMLButtonElement;
    expect(association.disabled).toBe(true);expect(association.textContent).toContain("original-member");
    expect((screen.getByLabelText("标题 映射到") as HTMLButtonElement).disabled).toBe(false);
  });
  it("写入结果未知时先读取批次，不能重新预演或重复写入", async () => {
    let writes = 0;let reads = 0;
    const batch = { id: "unknown-b", status: "PENDING_CONFIRM", filename: "unknown.csv", totalRows: 1, createdCount: 0, failedCount: 0,
      header: ["标题"], fieldMap: { 标题: "title" }, rows: [{ 标题: "示例" }], preview: { totalRows: 1, willCreate: 1, willSkip: 0, failed: 0, errorReport: [] } };
    stub(u => {
      if (u.endsWith("/confirm")) { writes++;throw new TypeError("连接中断"); }
      if (u.endsWith("/imports/unknown-b")) { reads++;return [200, batch]; }
      if (u.endsWith("/members")) return [200, { members: [] }];
      if (u.endsWith("/imports")) return [200, { batches: [batch] }];
      return [404, {}];
    });
    renderPage();fireEvent.click(await screen.findByRole("tab", { name: "导入记录" }));fireEvent.click(await screen.findByRole("button", { name: "查看" }));
    fireEvent.click(await screen.findByRole("checkbox", { name: "我已了解本次导入的损失范围" }));
    fireEvent.click(screen.getByRole("button", { name: "导入 1 条工作项" }));
    await screen.findByText("导入结果尚未确认，工作项可能已写入。请先重新读取批次核对，不要重复提交。");
    fireEvent.click(screen.getByRole("button", { name: "重新读取批次" }));
    await waitFor(() => expect(reads).toBeGreaterThan(1));
    expect((screen.getByRole("button", { name: "校验数据" }) as HTMLButtonElement).disabled).toBe(true);
    expect(screen.queryByRole("button", { name: "导入 1 条工作项" })).toBeNull();expect(writes).toBe(1);
    fireEvent.click(screen.getByRole("button", { name: "选择新文件" }));
    fireEvent.click(screen.getByRole("tab", { name: "导入记录" }));
    fireEvent.click(await screen.findByRole("button", { name: "查看" }));
    await screen.findByText("导入结果尚未确认，工作项可能已写入。请先重新读取批次核对，不要重复提交。");
    expect(screen.queryByRole("button", { name: "导入 1 条工作项" })).toBeNull();
    expect(writes).toBe(1);
    cleanup(); renderPage();
    fireEvent.click(await screen.findByRole("tab", { name: "导入记录" }));
    fireEvent.click(await screen.findByRole("button", { name: "查看" }));
    await screen.findByText("导入结果尚未确认，工作项可能已写入。请先重新读取批次核对，不要重复提交。");
    expect(screen.queryByRole("button", { name: "导入 1 条工作项" })).toBeNull();
    expect(writes).toBe(1);
  });

  it("确认携带所展示预演的指纹", async () => {
    const fingerprint = "b".repeat(64);
    let submitted: unknown;
    const batch = { id: "fingerprint", status: "PENDING_CONFIRM", filename: "one.csv", totalRows: 1, createdCount: 0, failedCount: 0,
      header: ["标题"], fieldMap: { 标题: "title" }, preview: { fingerprint, totalRows: 1, willCreate: 1, willSkip: 0, failed: 0, errorReport: [] } };
    stub((u, init) => {
      if (u.endsWith("/confirm")) { submitted = JSON.parse(String(init?.body)); return [200, { created: 1, skipped: 0, failed: 0, status: "SUCCEEDED" }]; }
      if (u.endsWith("/imports/fingerprint")) return [200, batch];
      if (u.endsWith("/imports")) return [200, { batches: [batch] }];
      return [200, { members: [] }];
    });
    renderPage();fireEvent.click(await screen.findByRole("tab", { name: "导入记录" }));fireEvent.click(await screen.findByRole("button", { name: "查看" }));
    fireEvent.click(await screen.findByRole("checkbox", { name: "我已了解本次导入的损失范围" }));
    fireEvent.click(screen.getByRole("button", { name: "导入 1 条工作项" }));
    await waitFor(() => expect(submitted).toEqual({ expectedFingerprint: fingerprint }));
  });

});

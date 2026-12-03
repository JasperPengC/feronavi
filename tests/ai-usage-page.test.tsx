import { beforeEach, afterEach, expect, it, vi } from "vitest";
import {
  cleanup,
  render,
  screen,
  fireEvent,
  waitFor,
  within,
} from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { ActorContext, type Actor } from "../src/client/lib/actor.ts";
import { AiUsagePage } from "../src/client/routes/AiUsagePage.tsx";
import { setLocale } from "../src/client/i18n/index.ts";
beforeEach(() => setLocale("zh-CN"));
const actor = {
  memberId: "m",
  permissions: ["ai:configure"],
  dataScopes: [{ scopeType: "ORG", scopeId: null }],
} as Actor;
const clients: QueryClient[] = [];
afterEach(() => {
  cleanup();
  clients.splice(0).forEach((q) => q.clear());
  vi.unstubAllGlobals();
});
function show(permissions = actor.permissions) {
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  clients.push(qc);
  return render(
    <QueryClientProvider client={qc}>
      <ActorContext.Provider value={{ ...actor, permissions }}>
        <AiUsagePage />
      </ActorContext.Provider>
    </QueryClientProvider>,
  );
}
it("独立显示模型版本、未知用量和旧版汇总，筛选回到第一页", async () => {
  const urls: string[] = [];
  vi.stubGlobal("fetch", async (input: unknown) => {
    urls.push(String(input));
    return new Response(
      JSON.stringify({
        from: "2026-12-01",
        to: "2026-12-03",
        page: 1,
        pageSize: 25,
        total: 26,
        summary: {
          modelCalls: 2,
          chatCalls: 1,
          embeddingCalls: 1,
          retrievals: 3,
          toolCalls: 4,
          failed: 1,
          totalTokens: 123,
          unknownTotalAttempts: 1,
        },
        models: [
          {
            model: "model-a",
            revision: "revision-a",
            provider: "OPENAI_COMPAT",
            modelCalls: 2,
            totalTokens: 123,
            unknownTotalAttempts: 1,
          },
        ],
        rows: [
          {
            id: "call",
            kind: "CHAT",
            source: "ASSISTANT",
            mode: "tools",
            model: "model-a",
            revision: "revision-a",
            status: "FAILED",
            totalTokens: null,
            inputTokens: null,
            outputTokens: null,
            cachedInputTokens: null,
            startedAt: "2026-12-03T00:00:00Z",
            durationMs: 100,
            errorCode: "UPSTREAM_TIMEOUT",
          },
        ],
        legacy: [
          { periodStart: "2026-12-01", tokens: 10, calls: 1, queries: 2 },
        ],
      }),
      { status: 200 },
    );
  });
  show();
  expect(
    (await screen.findAllByText("revision-a", { exact: false })).length,
  ).toBeGreaterThan(0);
  expect(screen.getAllByText("未知").length).toBeGreaterThan(0);
  expect(screen.getByText("旧版未分类汇总")).toBeTruthy();
  fireEvent.click(screen.getByRole("button", { name: "下一页" }));
  await waitFor(() => expect(urls.at(-1)).toContain("page=2"));
  fireEvent.change(screen.getByLabelText("模型名称"), {
    target: { value: "model-b" },
  });
  fireEvent.click(screen.getByRole("button", { name: "查询" }));
  await waitFor(() => expect(urls.at(-1)).toContain("model=model-b"));
  expect(urls.at(-1)).toContain("page=1");
});
it("没有权限不查询组织调用账本", () => {
  let reads = 0;
  vi.stubGlobal("fetch", async () => {
    reads++;
    return new Response("{}");
  });
  show([]);
  expect(screen.getByText("无权查看 AI 调用统计")).toBeTruthy();
  expect(reads).toBe(0);
});

function emptyResult() {
  return {
    total: 0,
    page: 1,
    pageSize: 25,
    summary: {
      totalTokens: null,
      modelCalls: 0,
      unknownTotalAttempts: 0,
      retrievals: 0,
      toolCalls: 0,
      failed: 0,
    },
    rows: [],
    models: [],
    legacy: [],
  };
}
it("相同条件再次查询会重新请求，已完成的调用不滞留在空缓存", async () => {
  let reads = 0;
  vi.stubGlobal("fetch", async () => {
    reads++;
    return Response.json(emptyResult());
  });
  show();
  await screen.findByRole("button", { name: "查询" });
  await waitFor(() => expect(reads).toBe(1));
  fireEvent.click(screen.getByRole("button", { name: "查询" }));
  await waitFor(() => expect(reads).toBe(2));
});
it("没有模型请求时显示零，不把空记录说成用量未知", async () => {
  vi.stubGlobal("fetch", async () => Response.json(emptyResult()));
  show();
  const label = await screen.findByText("已知 Token", { selector: "dt" });
  expect(within(label.parentElement!).getByText("0")).toBeTruthy();
});
it("默认范围外的升级前用量仍然可见，查看历史可切换到对应日期", async () => {
  const urls: string[] = [];
  vi.stubGlobal("fetch", async (url: unknown) => {
    urls.push(String(url));
    return Response.json({
      ...emptyResult(),
      legacySummary: {
        from: "2026-10-02",
        to: "2026-10-02",
        tokens: 292616,
        calls: 24,
        queries: 20,
        days: 1,
      },
    });
  });
  show();
  expect(await screen.findByText(/292,616/)).toBeTruthy();
  fireEvent.click(screen.getByRole("button", { name: "查看历史汇总" }));
  await waitFor(() => expect(urls.at(-1)).toContain("from=2026-10-02"));
  expect(urls.at(-1)).toContain("to=2026-10-02");
});

it("总览展示模型/入口/端点分布与趋势，切换粒度重新查询", async () => {
  const urls: string[] = [];
  vi.stubGlobal("fetch", async (url: unknown) => {
    urls.push(String(url));
    return Response.json({
      ...emptyResult(),
      summary: {
        modelCalls: 2,
        chatCalls: 2,
        embeddingCalls: 0,
        totalTokens: 120,
        inputTokens: 100,
        outputTokens: 20,
        cachedInputTokens: 80,
        unknownTotalAttempts: 1,
        averageDurationMs: 2500,
        failedModelCalls: 1,
        runningModelCalls: 0,
      },
      distributions: {
        model: [
          {
            label: "sample",
            modelCalls: 2,
            totalTokens: 120,
            unknownTotalAttempts: 1,
          },
        ],
        source: [
          {
            label: "ASSISTANT",
            modelCalls: 2,
            totalTokens: 120,
            unknownTotalAttempts: 1,
          },
        ],
        endpoint: [
          {
            label: "model.example",
            modelCalls: 2,
            totalTokens: 120,
            unknownTotalAttempts: 1,
          },
        ],
      },
      trend: [],
    });
  });
  show();
  expect(await screen.findByText("2.50s")).toBeTruthy();
  expect(screen.getByText("50.0%")).toBeTruthy();
  expect(screen.getByRole("region", { name: "模型使用分布" })).toBeTruthy();
  expect(screen.getByRole("region", { name: "调用入口分布" })).toBeTruthy();
  expect(screen.getByRole("region", { name: "服务端点分布" })).toBeTruthy();
  expect(screen.getByRole("region", { name: "Token 使用趋势" })).toBeTruthy();
  fireEvent.click(screen.getByRole("button", { name: "趋势粒度" }));
  fireEvent.click(await screen.findByRole("option", { name: "按小时" }));
  await waitFor(() => expect(urls.at(-1)).toContain("granularity=hour"));
});

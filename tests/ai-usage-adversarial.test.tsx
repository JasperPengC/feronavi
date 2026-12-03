import { afterEach, beforeEach, expect, it, vi } from "vitest";
import {
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { ActorContext, type Actor } from "../src/client/lib/actor.ts";
import { AiUsagePage } from "../src/client/routes/AiUsagePage.tsx";
import { AiUsageOverview } from "../src/client/components/ai-usage/AiUsageOverview.tsx";
import { AiUsageTrend } from "../src/client/components/ai-usage/AiUsageTrend.tsx";
import type { AiUsageResult } from "../src/client/components/ai-usage/types.ts";
import { setLocale } from "../src/client/i18n/index.ts";

const clients: QueryClient[] = [];
beforeEach(() => setLocale("zh-CN"));
afterEach(() => {
  cleanup();
  clients.splice(0).forEach((client) => client.clear());
  vi.unstubAllGlobals();
});
function fixture(): AiUsageResult {
  return {
    from: "2026-01-01",
    to: "2026-01-01",
    total: 2,
    page: 1,
    pageSize: 25,
    summary: {
      modelCalls: 2,
      chatCalls: 2,
      embeddingCalls: 0,
      totalTokens: 456789,
      inputTokens: 100,
      outputTokens: 20,
      cachedInputTokens: 0,
      unknownTotalAttempts: 0,
      unknownInputAttempts: 1,
      unknownOutputAttempts: 1,
      unknownCachedAttempts: 1,
    },
    distributions: {
      model: [
        {
          label: "private-model-revision",
          modelCalls: 2,
          totalTokens: 456789,
          unknownTotalAttempts: 0,
        },
      ],
    },
    trend: [
      {
        at: "2026-01-01T00:00:00Z",
        inputTokens: 100,
        outputTokens: 20,
        cachedInputTokens: 0,
        unknownInputAttempts: 1,
        unknownOutputAttempts: 1,
        unknownCachedAttempts: 1,
      },
    ],
    rows: [],
    models: [],
    legacy: [],
  };
}
function app(client: QueryClient) {
  const actor = {
    memberId: "owner",
    permissions: ["ai:configure"],
    dataScopes: [{ scopeType: "ORG", scopeId: null }],
  } as Actor;
  return (
    <QueryClientProvider client={client}>
      <ActorContext.Provider value={actor}>
        <AiUsagePage />
      </ActorContext.Provider>
    </QueryClientProvider>
  );
}

it("服务端撤销权限后清除已显示的数据，重试及重挂载也不闪回旧缓存", async () => {
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });
  clients.push(client);
  let allowed = true;
  let unblock: (() => void) | undefined;
  let pending = false;
  vi.stubGlobal("fetch", async () => {
    if (pending)
      await new Promise<void>((resolve) => {
        unblock = resolve;
      });
    return allowed
      ? Response.json(fixture())
      : Response.json(
          { code: "FORBIDDEN", message: "forbidden" },
          { status: 403 },
        );
  });
  const mounted = render(app(client));
  await screen.findByText("private-model-revision");
  allowed = false;
  fireEvent.click(screen.getByRole("button", { name: "刷新" }));
  await screen.findByRole("alert");
  expect(screen.queryByText("private-model-revision")).toBeNull();
  expect(screen.queryByText("456,789")).toBeNull();
  expect(screen.getByRole("alert").textContent).toContain("无权查看");
  mounted.unmount();
  pending = true;
  render(app(client));
  await waitFor(() => expect(unblock).toBeTypeOf("function"));
  expect(screen.queryByText("private-model-revision")).toBeNull();
  unblock!();
  await screen.findByRole("alert");
  pending = false;
  allowed = true;
  fireEvent.click(screen.getByRole("button", { name: "重试" }));
  await screen.findByText("private-model-revision");
});

it("切换筛选中止旧请求，迟到响应不能覆盖新结果", async () => {
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });
  clients.push(client);
  let oldSignal: AbortSignal | null | undefined;
  let release: (() => void) | undefined;
  vi.stubGlobal("fetch", async (url: unknown, init?: RequestInit) => {
    const model = new URL(String(url)).searchParams.get("model");
    if (model === "slow") {
      oldSignal = init?.signal;
      await new Promise<void>((resolve) => {
        release = resolve;
      });
    }
    const data = fixture();
    data.distributions!.model![0]!.label = model || "initial-model";
    return Response.json(data);
  });
  render(app(client));
  await screen.findByText("initial-model");
  fireEvent.change(screen.getByLabelText("模型名称"), {
    target: { value: "slow" },
  });
  fireEvent.submit(
    screen.getByRole("button", { name: "查询" }).closest("form")!,
  );
  await waitFor(() => expect(release).toBeTypeOf("function"));
  fireEvent.change(screen.getByLabelText("模型名称"), {
    target: { value: "fast" },
  });
  fireEvent.submit(
    screen.getByRole("button", { name: "查询" }).closest("form")!,
  );
  await screen.findByText("fast");
  expect(oldSignal?.aborted).toBe(true);
  release!();
  await waitFor(() => expect(client.isFetching()).toBe(0));
  expect(screen.queryByText("slow")).toBeNull();
  expect(screen.getByText("fast")).toBeTruthy();
});

it("输入、输出或缓存缺失时总览注明分项不完整，即使总 Token 已知", () => {
  render(<AiUsageOverview data={fixture()} />);
  expect(
    screen.getByText(/分项用量缺失.*输入.*1.*输出.*1.*缓存.*1/),
  ).toBeTruthy();
});

it("趋势明确指出当前时段的缺失分项，不能把部分累计画成完整用量", () => {
  render(
    <AiUsageTrend
      data={fixture()}
      from="2026-01-01"
      to="2026-01-01"
      granularity="day"
      onGranularityChange={() => {}}
    />,
  );
  expect(
    screen.getByText(/分项用量缺失.*输入.*1.*输出.*1.*缓存.*1/),
  ).toBeTruthy();
});

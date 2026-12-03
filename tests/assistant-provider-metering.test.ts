// @vitest-environment node
import { expect, it, vi, afterEach } from "vitest";
import { providerTurn } from "../src/server/services/assistant-provider.ts";
afterEach(() => vi.useRealTimers());
it("每次供应商请求前持久化开始，重试逐条结算且保留未知用量", async () => {
  vi.useFakeTimers();
  const events: string[] = [];
  const outcomes: unknown[] = [];
  let attempts = 0;
  const pending = providerTurn(
    { baseUrl: "https://model.example/v1", model: "alias", apiKey: "fixture" },
    [],
    [],
    {
      check: async () => {},
      delta: async () => {},
      reset: async () => {},
      beginAttempt: async () => {
        events.push("start");
        return async (outcome) => {
          events.push("finish");
          outcomes.push(outcome);
        };
      },
    },
    async () => {
      events.push("fetch");
      if (++attempts === 1) return new Response(null, { status: 503 });
      return new Response(
        'data: {"model":"actual-version","choices":[{"delta":{"content":"OK"}}],"usage":{"prompt_tokens":3,"completion_tokens":1,"total_tokens":4}}\n\ndata: [DONE]\n\n',
      );
    },
  );
  await vi.runAllTimersAsync();
  expect((await pending).content).toBe("OK");
  expect(events).toEqual([
    "start",
    "fetch",
    "finish",
    "start",
    "fetch",
    "finish",
  ]);
  expect(outcomes).toMatchObject([
    { outcome: "failed", totalTokens: null },
    { outcome: "completed", totalTokens: 4, returnedModel: "actual-version" },
  ]);
});
it("开始记录失败不发出模型请求", async () => {
  let sent = false;
  await expect(
    providerTurn(
      { baseUrl: "https://model.example", model: "m", apiKey: "" },
      [],
      [],
      {
        check: async () => {},
        delta: async () => {},
        reset: async () => {},
        beginAttempt: async () => {
          throw Error("账本不可用");
        },
      },
      async () => {
        sent = true;
        return new Response();
      },
    ),
  ).rejects.toThrow("账本不可用");
  expect(sent).toBe(false);
});

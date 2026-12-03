// @vitest-environment node
import { beforeEach, expect, it, vi } from "vitest";
const state = vi.hoisted(() => ({
  events: [] as string[],
  record: null as unknown,
  finished: null as unknown,
}));
vi.mock("../src/server/services/ai-usage.service.ts", () => ({
  beginAiCall: async (input: unknown) => {
    state.events.push("begin");
    state.record = input;
    return "call";
  },
  settleAiCall: async (_id: string, input: unknown) => {
    state.events.push("finish");
    state.finished = input;
  },
}));
vi.mock("../src/server/services/ai-effective-config.service.ts", () => ({
  readEffectiveModel: async () => {
    throw Error("不应重新读取配置");
  },
}));
vi.mock("../src/server/lib/safe-fetch.ts", () => ({
  safeOutboundFetch: async (
    url: string,
    init: RequestInit,
    fetcher: typeof fetch,
  ) => fetcher(url, init),
}));
import { embed } from "../src/server/services/ai-embedding.service.ts";
const config = {
  baseUrl: "https://model.example/v1",
  apiKey: "secret",
  model: "fixed-model",
  revision: "fixed-revision",
  providerId: null,
  provider: null,
  dimensions: 1024,
  generation: 1,
  space: "space-a",
};
beforeEach(() => {
  state.events = [];
  state.record = null;
  state.finished = null;
});
it("固定配置快照，成功但未返回用量仍记为未知", async () => {
  const result = await embed(["query"], {
    config,
    memberId: "member",
    source: "KNOWLEDGE",
    fetchImpl: async (_url, init) => {
      state.events.push("fetch");
      expect(JSON.parse(String(init!.body)).model).toBe("fixed-model");
      return new Response(
        JSON.stringify({ data: [{ embedding: Array(1024).fill(0.01) }] }),
      );
    },
  });
  expect(result).toMatchObject({ ok: true, tokens: null });
  expect(state.events).toEqual(["begin", "fetch", "finish"]);
  expect(state.record).toMatchObject({
    kind: "EMBEDDING",
    source: "KNOWLEDGE",
    snapshot: { model: "fixed-model", revision: "fixed-revision" },
  });
  expect(state.finished).toMatchObject({
    status: "SUCCEEDED",
    totalTokens: null,
  });
});
it("错误维度和非数值向量不进入索引，但供应商已返回的用量保留", async () => {
  for (const vector of [Array(3).fill(1), Array(1024).fill(null)]) {
    const result = await embed(["doc"], {
      config,
      fetchImpl: async () =>
        new Response(
          JSON.stringify({
            data: [{ embedding: vector }],
            usage: { total_tokens: 9 },
          }),
        ),
    });
    expect(result.ok).toBe(false);
    expect(state.finished).toMatchObject({ status: "FAILED", totalTokens: 9 });
  }
});

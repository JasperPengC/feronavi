// @vitest-environment node
import { expect, it } from "vitest";
import {
  normalizeAiUsage,
  summarizeAiCalls,
  modelSnapshot,
  aiCallsCsv,
  type AiCallView,
} from "../src/shared/ai-usage.ts";
it("调用CSV保留未知为空并防止模型名被表格当成公式", () => {
  const csv = aiCallsCsv([
    {
      model: "=SUM(1,2)",
      totalTokens: null,
      revision: 'a"b',
      inputTokens: 12,
    } as AiCallView,
  ]);
  expect(csv).toContain('"\'=SUM(1,2)"');
  expect(csv).toContain('"a""b"');
  expect(csv).toContain('"12"');
  expect(csv).not.toContain("null");
});
it("未返回用量时保持未知，非法与溢出值不进入累计", () => {
  expect(normalizeAiUsage({ prompt_tokens: 10, total_tokens: -1 })).toEqual({
    inputTokens: 10,
    outputTokens: null,
    cachedInputTokens: null,
    totalTokens: null,
  });
  expect(
    normalizeAiUsage({ prompt_tokens: Infinity, completion_tokens: 1.5 }),
  ).toEqual({
    inputTokens: null,
    outputTokens: null,
    cachedInputTokens: null,
    totalTokens: null,
  });
});
it("缓存是输入的子集，异常缓存不当成有效计量", () => {
  expect(
    normalizeAiUsage({
      prompt_tokens: 10,
      completion_tokens: 2,
      total_tokens: 12,
      prompt_tokens_details: { cached_tokens: 11 },
    }),
  ).toEqual({
    inputTokens: 10,
    outputTokens: 2,
    totalTokens: 12,
    cachedInputTokens: null,
  });
});
it("失败用量保留，检索和外部工具不混入模型调用或未知模型Token", () => {
  const calls = [
    {
      kind: "CHAT",
      status: "SUCCEEDED",
      inputTokens: 100,
      outputTokens: 20,
      totalTokens: 120,
      cachedInputTokens: 80,
    },
    {
      kind: "CHAT",
      status: "FAILED",
      inputTokens: 30,
      outputTokens: null,
      totalTokens: null,
      cachedInputTokens: null,
    },
    {
      kind: "EMBEDDING",
      status: "SUCCEEDED",
      inputTokens: 10,
      outputTokens: null,
      totalTokens: 10,
      cachedInputTokens: null,
    },
    {
      kind: "RETRIEVAL",
      status: "SUCCEEDED",
      inputTokens: null,
      outputTokens: null,
      totalTokens: null,
      cachedInputTokens: null,
    },
    {
      kind: "TOOL",
      status: "SUCCEEDED",
      inputTokens: null,
      outputTokens: null,
      totalTokens: null,
      cachedInputTokens: null,
    },
  ];
  expect(summarizeAiCalls(calls)).toMatchObject({
    modelCalls: 3,
    retrievals: 1,
    toolCalls: 1,
    failed: 1,
    totalTokens: 130,
    unknownTotalAttempts: 1,
    inputTokens: 140,
  });
});
it("完全未知的总量不显示零，真实零用量保持零", () => {
  expect(
    summarizeAiCalls([{ kind: "CHAT", status: "FAILED", totalTokens: null }]),
  ).toMatchObject({ totalTokens: null, unknownTotalAttempts: 1 });
  expect(
    summarizeAiCalls([{ kind: "CHAT", status: "SUCCEEDED", totalTokens: 0 }]),
  ).toMatchObject({ totalTokens: 0, unknownTotalAttempts: 0 });
});
it("缺失明细区分失败、处理中和成功未报告，向量的缓存与输出不算缺失", () => {
  const summary = summarizeAiCalls([
    { kind: "CHAT", status: "FAILED", inputTokens: null },
    { kind: "CHAT", status: "RUNNING", inputTokens: null },
    { kind: "CHAT", status: "SUCCEEDED", inputTokens: 10, outputTokens: 2, totalTokens: 12, cachedInputTokens: null },
    { kind: "EMBEDDING", status: "SUCCEEDED", inputTokens: 5, totalTokens: 5, outputTokens: null, cachedInputTokens: null },
    { kind: "TOOL", status: "FAILED" },
  ]);
  expect(summary).toMatchObject({ incompleteUsageFailedCalls: 1, incompleteUsageRunningCalls: 1, incompleteUsageSucceededCalls: 1, totalTokens: 17 });
});
it("配置快照不包含密钥或URL里的凭据和查询，版本显式保存", () => {
  const snapshot = modelSnapshot({
    baseUrl: "https://alice:secret@models.example/v1?key=hidden",
    model: "model-a",
    apiKey: "secret",
    revision: "version-a",
  });
  expect(snapshot).toMatchObject({
    endpointHost: "models.example",
    model: "model-a",
    revision: "version-a",
  });
  expect(JSON.stringify(snapshot)).not.toMatch(/secret|hidden|alice/);
});

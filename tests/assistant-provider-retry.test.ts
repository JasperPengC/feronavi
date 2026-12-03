// @vitest-environment node
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { providerTurn, type AssistantHooks } from "../src/server/services/assistant-provider.ts";
import type { AssistantUsageAttempt } from "../src/shared/assistant-usage.ts";

const config = { baseUrl: "https://model.example/v1", apiKey: "fixture", model: "fixture" };
const completed = () => new Response('data: {"choices":[{"delta":{"content":"答案"},"finish_reason":"stop"}],"usage":{"prompt_tokens":3,"completion_tokens":2,"total_tokens":5}}\n\ndata: [DONE]\n\n');
const hooks = (overrides: Partial<AssistantHooks> = {}): AssistantHooks => ({ check: async () => {}, delta: async () => {}, reset: async () => {}, ...overrides });

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(new Date("2026-11-28T00:00:00Z"));
  vi.spyOn(Math, "random").mockReturnValue(0.5);
});
afterEach(() => { vi.useRealTimers(); vi.restoreAllMocks(); });

it("连接失败按指数退避后恢复，保留失败尝试的未知用量", async () => {
  const dispatches: number[] = [];
  const started = Date.now();
  const pending = providerTurn(config, [], [], hooks(), async () => {
    dispatches.push(Date.now() - started);
    if (dispatches.length < 3) throw new TypeError("fetch failed", { cause: { code: "ECONNRESET" } });
    return completed();
  });
  await vi.advanceTimersByTimeAsync(0);
  expect(dispatches).toEqual([0]);
  await vi.advanceTimersByTimeAsync(749);
  expect(dispatches).toEqual([0]);
  await vi.advanceTimersByTimeAsync(1);
  expect(dispatches).toEqual([0, 750]);
  await vi.advanceTimersByTimeAsync(1499);
  expect(dispatches).toHaveLength(2);
  await vi.advanceTimersByTimeAsync(1);
  const result = await pending;
  expect(dispatches).toEqual([0, 750, 2250]);
  expect(result.content).toBe("答案");
  expect(result.usageDetails).toMatchObject({ totalTokens: 5, complete: false });
  expect(result.usageDetails.attempts.map(attempt => attempt.outcome)).toEqual(["failed", "failed", "completed"]);
});

it.each([0, 1])("随机抖动有非零等待且第二次退避增长（random=%s）", async random => {
  vi.mocked(Math.random).mockReturnValue(random);
  const dispatches: number[] = [];
  const started = Date.now();
  const pending = providerTurn(config, [], [], hooks(), async () => {
    dispatches.push(Date.now() - started);
    if (dispatches.length < 3) throw new TypeError("fetch failed");
    return completed();
  });
  await vi.runAllTimersAsync();
  await pending;
  expect(dispatches).toEqual(random === 0 ? [0, 500, 1500] : [0, 1000, 3000]);
});

it.each([408, 429, 500, 502, 503, 504])("HTTP%s释放失败响应后退避重试", async status => {
  let requests = 0, cancelled = false;
  const pending = providerTurn(config, [], [], hooks(), async () => ++requests === 1
    ? new Response(new ReadableStream({ cancel() { cancelled = true; } }), { status })
    : completed());
  await vi.advanceTimersByTimeAsync(0);
  expect(cancelled).toBe(true);
  expect(requests).toBe(1);
  await vi.advanceTimersByTimeAsync(750);
  expect((await pending).content).toBe("答案");
  expect(requests).toBe(2);
});

it.each(["3", "Sat, 28 Nov 2026 00:00:03 GMT"])("Retry-After=%s到期前不发起下一次请求", async retryAfter => {
  let requests = 0;
  const pending = providerTurn(config, [], [], hooks(), async () => ++requests === 1
    ? new Response(null, { status: 429, headers: { "retry-after": retryAfter } }) : completed());
  await vi.advanceTimersByTimeAsync(2999);
  expect(requests).toBe(1);
  await vi.advanceTimersByTimeAsync(1);
  expect((await pending).content).toBe("答案");
  expect(requests).toBe(2);
});

it.each(["invalid", "-1", "0", "Fri, 27 Nov 2026 23:59:59 GMT"])("异常或已过期Retry-After=%s仍有本地退避", async retryAfter => {
  let requests = 0;
  const pending = providerTurn(config, [], [], hooks(), async () => ++requests === 1
    ? new Response(null, { status: 503, headers: { "retry-after": retryAfter } }) : completed());
  await vi.advanceTimersByTimeAsync(749);
  expect(requests).toBe(1);
  await vi.advanceTimersByTimeAsync(1);
  expect((await pending).content).toBe("答案");
});

it.each(["120", "999999999999999999999999", "Sat, 28 Nov 2026 00:02:00 GMT"])("过长Retry-After=%s不提前重试或无限等待", async retryAfter => {
  let requests = 0;
  const pending = providerTurn(config, [], [], hooks(), async () => {
    requests++;
    return new Response(null, { status: 503, headers: { "retry-after": retryAfter } });
  });
  await expect(pending).rejects.toMatchObject({ cause: { status: 503 } });
  expect(requests).toBe(1);
  expect(vi.getTimerCount()).toBe(0);
});

it("重试耗尽后停止，最多3次尝试且没有额外等待", async () => {
  let requests = 0;
  const attempts: AssistantUsageAttempt[] = [];
  const pending = providerTurn(config, [], [], hooks({ usage: async attempt => { attempts.push(attempt); } }), async () => {
    requests++;
    throw new TypeError("fetch failed");
  });
  const rejected = expect(pending).rejects.toThrow("模型服务暂不可用");
  await vi.runAllTimersAsync();
  await rejected;
  expect(requests).toBe(3);
  expect(attempts).toHaveLength(3);
  expect(attempts.every(attempt => attempt.outcome === "failed" && attempt.totalTokens === null)).toBe(true);
  expect(vi.getTimerCount()).toBe(0);
});

it.each(["user", "deadline"])("退避期间%s取消立即停止且不生成未发出的usage尝试", async reason => {
  const controller = new AbortController();
  const cancellation = new DOMException("cancelled", reason === "deadline" ? "TimeoutError" : "AbortError");
  const attempts: AssistantUsageAttempt[] = [];
  let requests = 0, resets = 0;
  const pending = providerTurn(config, [], [], hooks({ signal: controller.signal, reset: async () => { resets++; }, usage: async attempt => { attempts.push(attempt); } }), async () => {
    requests++;
    throw new TypeError("fetch failed");
  });
  const settled = pending.catch(error => error);
  await vi.advanceTimersByTimeAsync(200);
  controller.abort(cancellation);
  expect(await settled).toBe(cancellation);
  expect(requests).toBe(1);
  expect(resets).toBe(0);
  expect(attempts).toHaveLength(1);
  expect(vi.getTimerCount()).toBe(0);
});

it("退避结束后重新检查权限，撤权后不发送下一次请求", async () => {
  let requests = 0, revoked = false;
  const pending = providerTurn(config, [], [], hooks({ check: async () => { if (revoked) throw Error("revoked"); } }), async () => {
    requests++;
    throw new TypeError("fetch failed");
  });
  const settled = pending.catch(error => error);
  await vi.advanceTimersByTimeAsync(100);
  revoked = true;
  await vi.advanceTimersByTimeAsync(650);
  expect(await settled).toMatchObject({ message: "revoked" });
  expect(requests).toBe(1);
});

it("部分正文断流后先退避，再清空前次正文并恢复，不执行部分工具调用", async () => {
  let requests = 0;
  const events: string[] = [];
  const pending = providerTurn(config, [], [], hooks({ delta: async text => { events.push(text); }, reset: async () => { events.push("RESET"); } }), async () => ++requests === 1
    ? new Response('data: {"choices":[{"delta":{"content":"半截","tool_calls":[{"index":0,"id":"partial","function":{"name":"code_execute","arguments":"{"}}]}}]}\n\n') : completed());
  await vi.advanceTimersByTimeAsync(0);
  expect(events).toEqual(["半截"]);
  expect(requests).toBe(1);
  await vi.advanceTimersByTimeAsync(750);
  const result = await pending;
  expect(events).toEqual(["半截", "RESET", "答案"]);
  expect(result.content).toBe("答案");
  expect(result.calls).toEqual([]);
  expect(result.usageDetails.complete).toBe(false);
});

it.each([400, 401, 403, 404, 422])("HTTP%s直接失败，不退避重试", async status => {
  let requests = 0;
  await expect(providerTurn(config, [], [], hooks(), async () => {
    requests++;
    return new Response("private provider error", { status });
  })).rejects.toMatchObject({ message: "模型服务暂不可用", cause: { status } });
  expect(requests).toBe(1);
  expect(vi.getTimerCount()).toBe(0);
});

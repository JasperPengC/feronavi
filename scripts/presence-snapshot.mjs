import { performance } from "node:perf_hooks";
import { setTimeout as delay } from "node:timers/promises";

// 当前 Playwright 1.65.1 会把 async predicate 的 Promise 当作 truthy；在 Node 侧等待每次读取。
export async function waitSnapshot(page, usernames, timeout, { now = () => performance.now(), sleep = delay } = {}) {
  const expected = [...usernames].sort();
  const deadline = now() + timeout;
  let lastDetail = "尚未收到快照";

  while (now() < deadline) {
    const remaining = deadline - now();
    if (remaining <= 0) break;
    try {
      const snapshot = await page.evaluate(async (requestTimeout) => {
        try {
          const response = await fetch("/api/v1/presence", {
            credentials: "same-origin",
            signal: AbortSignal.timeout(requestTimeout),
          });
          return response.ok ? await response.json() : false;
        } catch { return false; }
      }, Math.floor(Math.min(1000, remaining)));

      // 请求及响应传输也消耗同一预算；deadline 到达后返回的匹配不能通过。
      if (now() >= deadline) break;
      const actual = Array.isArray(snapshot?.online)
        ? snapshot.online.map((member) => member?.username).sort() : null;
      if (snapshot?.count === expected.length && actual?.length === expected.length
        && actual.every((username, index) => username === expected[index]) && now() < deadline) {
        return { ok: true, detail: actual.join(", ") };
      }
      lastDetail = `count=${snapshot?.count ?? "?"}, online=${actual?.join(", ") ?? "?"}`;
    } catch (error) {
      lastDetail = error instanceof Error ? error.message : String(error);
    }

    const pause = Math.min(100, deadline - now());
    if (pause > 0) await sleep(pause);
  }
  return { ok: false, detail: `等待在线名单 ${expected.join(", ")} 超过 ${timeout}ms；${lastDetail}`.slice(0, 160) };
}

// @vitest-environment node
import { test } from "vitest";
import assert from "node:assert/strict";
import { runInNewContext } from "node:vm";
import { waitSnapshot } from "../scripts/presence-snapshot.mjs";

const snapshot = (usernames, count = usernames.length) => ({
  count,
  online: usernames.map((username) => ({ username })),
});

function scenario(reads) {
  let time = 0;
  let index = 0;
  const requestTimeouts = [];
  const sleeps = [];
  const read = async () => {
    const response = reads[index++];
    assert.ok(response, "不应在预算耗尽或名单匹配后继续请求");
    await Promise.resolve();
    time += response.duration ?? 0;
    if (response.error) throw response.error;
    return response.value;
  };
  const page = {
    async evaluate(_predicate, requestTimeout) {
      requestTimeouts.push(requestTimeout);
      return read();
    },
    // 模拟已记录的 Playwright 1.65.1 行为：Promise 被当作 truthy，
    // 首次异步 predicate 最终为 false 时仍返回 false handle，没有再次轮询。
    async waitForFunction(_predicate, expected) {
      const value = await read();
      const actual = value?.online?.map((member) => member.username).sort();
      const match = value?.count === expected.length
        && JSON.stringify(actual) === JSON.stringify(expected);
      return { jsonValue: async () => match ? value : false, dispose: async () => {} };
    },
  };
  const clock = {
    now: () => time,
    sleep: async (duration) => {
      sleeps.push(duration);
      time += duration;
    },
  };
  return { page, clock, requestTimeouts, sleeps, reads: () => index, time: () => time };
}

test("首轮异步读取 false 后继续轮询，次轮精确名单才能通过", async () => {
  const fixture = scenario([
    { value: false, duration: 10 },
    { value: snapshot(["demo", "member"]), duration: 10 },
  ]);
  const result = await waitSnapshot(fixture.page, ["member", "demo"], 1000, fixture.clock);
  assert.deepEqual(result, { ok: true, detail: "demo, member" });
  assert.equal(fixture.reads(), 2);
  assert.equal(fixture.time(), 120);
});

for (const duration of [250, 251]) {
  test(`在 ${duration}ms 返回匹配名单不能通过 250ms 的 deadline`, async () => {
    const fixture = scenario([{ value: snapshot(["demo"]), duration }]);
    const result = await waitSnapshot(fixture.page, ["demo"], 250, fixture.clock);
    assert.equal(result.ok, false);
    assert.match(result.detail, /250/);
    assert.equal(fixture.reads(), 1);
    assert.deepEqual(fixture.sleeps, []);
  });
}

test("人数和完整用户名集合必须同时精确匹配", async () => {
  const fixture = scenario([
    { value: snapshot(["demo", "member"], 1) },
    { value: snapshot(["demo", "other"], 2) },
    { value: snapshot(["demo", "member", "extra"], 2) },
    { value: snapshot(["demo"], 2) },
    { value: { count: 2, online: {} } },
    { value: snapshot(["member", "demo"], 2) },
  ]);
  const result = await waitSnapshot(fixture.page, ["demo", "member"], 1000, fixture.clock);
  assert.deepEqual(result, { ok: true, detail: "demo, member" });
  assert.equal(fixture.reads(), 6);
});

test("读取错误和空响应不能提前结束，deadline 内的下一次匹配仍可通过", async () => {
  const fixture = scenario([
    { error: new Error("连接暂时关闭"), duration: 20 },
    { value: null, duration: 20 },
    { value: snapshot(["demo"]), duration: 20 },
  ]);
  const result = await waitSnapshot(fixture.page, ["demo"], 500, fixture.clock);
  assert.deepEqual(result, { ok: true, detail: "demo" });
  assert.equal(fixture.reads(), 3);
  assert.equal(fixture.time(), 260);
});

test("最后一轮 fetch 和 poll 不超过剩余预算，也不重设 deadline", async () => {
  const fixture = scenario([
    { value: false, duration: 10 },
    { value: false, duration: 20 },
  ]);
  const result = await waitSnapshot(fixture.page, ["demo"], 145, fixture.clock);
  assert.equal(result.ok, false);
  assert.deepEqual(fixture.requestTimeouts, [145, 35]);
  assert.deepEqual(fixture.sleeps, [100, 15]);
  assert.equal(fixture.time(), 145);
  assert.equal(fixture.reads(), 2);
});

test("每次 fetch 最长 1000ms；不足 1ms 时不能扩展预算", async () => {
  const long = scenario([{ value: snapshot(["demo"]), duration: 1 }]);
  assert.equal((await waitSnapshot(long.page, ["demo"], 2500, long.clock)).ok, true);
  assert.deepEqual(long.requestTimeouts, [1000]);

  const short = scenario([{ value: snapshot(["demo"]), duration: 0.5 }]);
  assert.equal((await waitSnapshot(short.page, ["demo"], 0.5, short.clock)).ok, false);
  assert.deepEqual(short.requestTimeouts, [0]);
  assert.deepEqual(short.sleeps, []);
});

test("实际浏览器 predicate 保持同源 fetch，并重试网络错误与非 2xx 响应", async () => {
  let time = 0;
  const requests = [];
  const page = {
    evaluate: (predicate, requestTimeout) => runInNewContext(`(${predicate})(requestTimeout)`, {
      requestTimeout,
      AbortSignal: { timeout: (timeout) => ({ timeout }) },
      fetch: async (url, options) => {
        requests.push({ url, credentials: options.credentials, timeout: options.signal.timeout });
        time += 5;
        if (requests.length === 1) throw new Error("临时网络错误");
        if (requests.length === 2) return { ok: false };
        return { ok: true, json: async () => snapshot(["demo"]) };
      },
    }),
  };
  const result = await waitSnapshot(page, ["demo"], 500, {
    now: () => time,
    sleep: async (duration) => { time += duration; },
  });
  assert.deepEqual(result, { ok: true, detail: "demo" });
  assert.deepEqual(requests, [
    { url: "/api/v1/presence", credentials: "same-origin", timeout: 500 },
    { url: "/api/v1/presence", credentials: "same-origin", timeout: 395 },
    { url: "/api/v1/presence", credentials: "same-origin", timeout: 290 },
  ]);
});

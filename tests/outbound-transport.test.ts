// @vitest-environment node
import { createServer } from "node:http";
import { connect } from "node:net";
import { expect, it, vi } from "vitest";
import { Agent } from "undici";
const state = vi.hoisted(() => ({ port: 0 }));
vi.mock("undici", async importOriginal => {
  const actual = await importOriginal<typeof import("undici")>();
  return { ...actual, Agent: class extends actual.Agent {
    constructor() {
      super({ connect(_options, callback) {
        const socket = connect({ host: "127.0.0.1", port: state.port });
        socket.once("connect", () => callback(null, socket));
        socket.once("error", error => callback(error, null));
      } });
    }
  } };
});
import { safeOutboundFetch } from "../src/server/lib/safe-fetch.ts";
import { providerTurn } from "../src/server/services/assistant-provider.ts";
it("Node 内置 fetch 与真实 Undici dispatcher 完成请求及响应读取", async () => {
  // 只替换 socket 目标；保留真实 Agent、内置 fetch、HTTP 协议和响应流。
  expect(Agent).toBeDefined();
  const received: string[] = [];
  const server = createServer((req, res) => {
    req.on("data", chunk => received.push(String(chunk)));
    req.on("end", () => { res.setHeader("content-type", "application/json"); res.end(JSON.stringify({ ok: true })); });
  });
  await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
  state.port = (server.address() as { port: number }).port;
  try {
    const response = await safeOutboundFetch("https://1.1.1.1/check", { method: "POST", body: "test-payload" });
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ ok: true });
    expect(received.join("")).toBe("test-payload");
  } finally { server.closeAllConnections(); await new Promise<void>(resolve => server.close(() => resolve())); }
});

it("真实连接重置后由供应商适配器退避恢复，计量保留未知失败且正文不重复", async () => {
  const received: { at: number; body: string }[] = [];
  const events: string[] = [];
  const server = createServer((req, res) => {
    let body = "";
    req.on("data", chunk => { body += String(chunk); });
    req.on("end", () => {
      received.push({ at: Date.now(), body });
      if (received.length === 1) { req.socket.destroy(); return; }
      res.setHeader("content-type", "text/event-stream");
      res.end('data: {"choices":[{"delta":{"content":"恢复成功"},"finish_reason":"stop"}],"usage":{"prompt_tokens":3,"completion_tokens":2,"total_tokens":5}}\n\ndata: [DONE]\n\n');
    });
  });
  await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
  state.port = (server.address() as { port: number }).port;
  try {
    const result = await providerTurn({ baseUrl: "https://1.1.1.1/v1", apiKey: "fixture", model: "fixture" }, [], [], {
      check: async () => {},
      delta: async text => { events.push(text); },
      reset: async () => { events.push("RESET"); },
    });
    expect(received).toHaveLength(2);
    expect(received[1]!.at - received[0]!.at).toBeGreaterThanOrEqual(450);
    expect(received[1]!.body).toBe(received[0]!.body);
    expect(result.content).toBe("恢复成功");
    expect(events).toEqual(["RESET", "恢复成功"]);
    expect(result.usageDetails).toMatchObject({ totalTokens: 5, complete: false });
    expect(result.usageDetails.attempts.map(attempt => attempt.outcome)).toEqual(["failed", "completed"]);
  } finally { server.closeAllConnections(); await new Promise<void>(resolve => server.close(() => resolve())); }
});

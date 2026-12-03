import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { createServer } from "node:http";
import { once } from "node:events";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

const bin = fileURLToPath(new URL("../bin/feronavi-mcp.mjs", import.meta.url));
test("生成 Codex TOML 配置并正确转义", () => {
  const result = spawnSync(process.execPath, [bin, "--print-config", "--client", "codex"], {
    encoding: "utf8", env: { ...process.env, FERONAVI_URL: "https://example.test", FERONAVI_TOKEN: 'fero_"test' },
  });
  assert.equal(result.status, 0);
  assert.match(result.stdout, /^\[mcp_servers\.feronavi\]/u);
  assert.match(result.stdout, /\[mcp_servers\.feronavi\.env\]/u);
  assert.ok(result.stdout.includes('FERONAVI_TOKEN = "fero_\\"test"'));
  assert.match(result.stdout, /FERONAVI_MODE = "code"/u);
});

test("未知参数和客户端不能静默接受", () => {
  for (const args of [["--unknown"], ["--url"], ["--print-config", "--client", "other", "--url", "https://example.test", "--token", "test"]]) {
    const result = spawnSync(process.execPath, [bin, ...args], { encoding: "utf8" });
    assert.equal(result.status, 2);
    assert.equal(result.stdout, "");
  }
});
test("配置模板也先拒绝无效地址且不输出令牌", () => {
  for (const address of ["file:///tmp/mcp", "https://user:pass@example.test", "https://example.test?token=secret", "https://example.test/#fragment", "http://["]) {
    const result = spawnSync(process.execPath, [bin, "--print-config", "--url", address, "--token", "sensitive-fixture"], { encoding: "utf8" });
    assert.equal(result.status, 2);
    assert.equal(result.stdout, "");
    assert.ok(!result.stderr.includes("sensitive-fixture"));
  }
});

async function bridge(t, handler, extraEnv = {}, args = []) {
  const server = createServer(handler);
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const base = `http://127.0.0.1:${server.address().port}`;
  const child = spawn(process.execPath, [bin, ...args], { env: { ...process.env,
    FERONAVI_URL: base, FERONAVI_TOKEN: "test-secret", FERONAVI_MODE: "tools", ...(typeof extraEnv === "function" ? extraEnv(base) : extraEnv),
  }, stdio: ["pipe", "pipe", "pipe"] });
  let output = "", errors = "";
  child.stdout.on("data", chunk => { output += chunk; });
  child.stderr.on("data", chunk => { errors += chunk; });
  t.after(async () => {
    child.kill(); server.closeAllConnections();
    await new Promise(resolve => server.close(resolve));
    assert.ok(!output.includes("test-secret") && !errors.includes("test-secret"));
  });
  return {
    send: id => child.stdin.write(JSON.stringify({ jsonrpc: "2.0", id, method: "ping" }) + "\n"),
    sendMessage: message => child.stdin.write(JSON.stringify(message) + "\n"),
    async receive(id) {
      const deadline = Date.now() + 2000;
      while (Date.now() < deadline) {
        const messages = output.trim().split("\n").filter(Boolean).map(line => JSON.parse(line));
        const response = messages.find(message => message.id === id);
        if (response) return response;
        await new Promise(resolve => setTimeout(resolve, 10));
      }
      assert.fail(`请求 ${id} 未得到响应`);
    },
  };
}

test("SSE 支持 CRLF 分隔的多个消息", async t => {
  const client = await bridge(t, (_request, response) => {
    response.writeHead(200, { "content-type": "text/event-stream" });
    response.end('data: {"jsonrpc":"2.0","method":"notifications/message"}\r\n\r\ndata: {"jsonrpc":"2.0","id":1,"result":{}}\r\n\r\n');
  });
  client.send(1);
  assert.deepEqual((await client.receive(1)).result, {});
});
test("mode与endpoint配置保持反代子路径，CLI覆盖环境且地址参数互斥", () => {
  const env = { ...process.env, FERONAVI_URL: "https://old.test", FERONAVI_MODE: "tools", FERONAVI_TOKEN: "fixture" };
  const result = spawnSync(process.execPath, [bin, "--print-config", "--mode", "code", "--endpoint", "https://example.test/reverse/api/v1/mcp/code"], { encoding: "utf8", env });
  assert.equal(result.status, 0);
  const printed = JSON.parse(result.stdout).mcpServers.feronavi.env;
  assert.equal(printed.FERONAVI_ENDPOINT, "https://example.test/reverse/api/v1/mcp/code");
  assert.equal(printed.FERONAVI_MODE, "code");
  assert.equal(printed.FERONAVI_URL, undefined);
  const bad = spawnSync(process.execPath, [bin, "--url", "https://example.test", "--endpoint", "https://example.test/mcp"], { encoding: "utf8", env });
  assert.equal(bad.status, 2);
});
async function messageOf(request) {
  let body = ""; for await (const chunk of request) body += chunk;
  return body ? JSON.parse(body) : {};
}
const initialize = { jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-03-26", clientInfo: { name: "fixture", version: "1" }, capabilities: {} } };
test("省略模式默认Code，显式Tools继续使用传统入口", async t => {
  for (const [mode, expectedPath] of [[undefined, "/api/v1/mcp/code"], ["tools", "/api/v1/mcp"]]) {
    const paths = [];
    const client = await bridge(t, async (request, response) => {
      paths.push(request.url); const message = await messageOf(request);
      response.setHeader("content-type", "application/json");
      response.end(JSON.stringify({ jsonrpc: "2.0", id: message.id, result: { capabilities: { experimental: { feronaviCodeMode: { version: 1 } } } } }));
    }, { FERONAVI_MODE: mode });
    client.sendMessage(initialize);
    assert.ok((await client.receive(1)).result);
    assert.deepEqual(paths, [expectedPath]);
  }
});
test("code模式验证版本并保留根地址反代路径", async t => {
  const paths = [];
  const client = await bridge(t, async (request, response) => {
    paths.push(request.url); const message = await messageOf(request);
    response.setHeader("content-type", "application/json");
    response.end(JSON.stringify({ jsonrpc: "2.0", id: message.id, result: { capabilities: { experimental: { feronaviCodeMode: { version: 1 } } } } }));
  }, base => ({ FERONAVI_URL: base + "/reverse", FERONAVI_MODE: "code" }));
  client.sendMessage(initialize); await client.receive(1);
  assert.deepEqual(paths, ["/reverse/api/v1/mcp/code"]);
});
test("不支持code版本时明确失败且不回退、不发送后续业务", async t => {
  let requests = 0;
  const client = await bridge(t, async (request, response) => {
    requests++; const message = await messageOf(request);
    response.setHeader("content-type", "application/json");
    response.end(JSON.stringify({ jsonrpc: "2.0", id: message.id, result: { capabilities: {} } }));
  }, { FERONAVI_MODE: "code" });
  client.sendMessage(initialize);
  assert.equal((await client.receive(1)).error.code, -32000);
  client.sendMessage({ jsonrpc: "2.0", id: 2, method: "tools/call", params: { name: "code.execute", arguments: { code: "return true;" } } });
  assert.equal((await client.receive(2)).error.code, -32000);
  assert.equal(requests, 1);
});
test("stdio取消通过独立控制请求到达长执行之前", async t => {
  let executionId, cancelledId;
  const client = await bridge(t, async (request, response) => {
    const message = await messageOf(request);
    if (request.url.includes("/cancel")) { cancelledId = decodeURIComponent(request.url.split("/").at(-2)); response.end("{}"); return; }
    if (message.method === "initialize") { response.setHeader("content-type", "application/json"); response.end(JSON.stringify({ jsonrpc: "2.0", id: 1, result: { capabilities: { experimental: { feronaviCodeMode: { version: 1 } } } } })); return; }
    executionId = message.params.arguments.requestId;
  }, { FERONAVI_MODE: "code", FERONAVI_REQUEST_TIMEOUT_MS: "1500" });
  client.sendMessage(initialize); await client.receive(1);
  client.sendMessage({ jsonrpc: "2.0", id: 2, method: "tools/call", params: { name: "code.execute", arguments: { code: "await new Promise(()=>{});" } } });
  await new Promise(resolve => setTimeout(resolve, 80));
  client.sendMessage({ jsonrpc: "2.0", method: "notifications/cancelled", params: { requestId: 2 } });
  const deadline = Date.now() + 600;
  while (!cancelledId && Date.now() < deadline) await new Promise(resolve => setTimeout(resolve, 10));
  assert.ok(executionId); assert.equal(cancelledId, executionId);
});

for (const body of ["invalid json", "", '{"jsonrpc":"2.0","id":99,"result":{}}']) {
  test(`无效上游响应返回对应请求的错误：${body || "空响应"}`, async t => {
    const client = await bridge(t, (_request, response) => {
      response.writeHead(200, { "content-type": "application/json" }); response.end(body);
    });
    client.send(1);
    assert.equal((await client.receive(1)).error.code, -32000);
  });
}

test("请求超时后队列可继续处理下个请求", async t => {
  let count = 0;
  const client = await bridge(t, (_request, response) => {
    if (++count === 1) return;
    response.writeHead(200, { "content-type": "application/json" });
    response.end('{"jsonrpc":"2.0","id":2,"result":{}}');
  }, { FERONAVI_REQUEST_TIMEOUT_MS: "100" });
  client.send(1); client.send(2);
  assert.equal((await client.receive(1)).error.code, -32000);
  assert.deepEqual((await client.receive(2)).result, {});
});

test("JSON 工具内容中的 data: 不应误判为 SSE", async t => {
  const client = await bridge(t, (_request, response) => {
    response.writeHead(200, { "content-type": "application/json" });
    response.end('{"jsonrpc":"2.0","id":1,"result":{"text":"data: example"}}');
  });
  client.send(1);
  assert.equal((await client.receive(1)).result.text, "data: example");
});

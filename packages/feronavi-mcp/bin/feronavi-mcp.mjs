#!/usr/bin/env node
/**
 * Feronavi MCP stdio 桥。
 *
 * 设计目标：像主流 MCP server 一样 `npx -y feronavi-mcp` 即可接入，
 * 不需要把 Feronavi 仓库放在本地，也不需要维护额外的 skills 文档。
 *
 * 原理：MCP 客户端通过 stdio 发 JSON-RPC；本进程把每条消息 POST 到
 *       默认 `<FERONAVI_URL>/api/v1/mcp/code`，带 Bearer API 令牌，再把响应写回 stdout。
 *       服务端已有的 Streamable HTTP MCP 端点负责全部工具与权限。
 *
 * 配置（二选一）：
 *   npx -y feronavi-mcp --url http://127.0.0.1:3000 --token fero_xxx
 *   FERONAVI_URL=http://127.0.0.1:3000 FERONAVI_TOKEN=fero_xxx npx -y feronavi-mcp
 *
 * stdout 只允许 MCP 协议数据；日志一律 stderr。
 */
import { readFileSync } from "node:fs";
import { randomUUID } from "node:crypto";
import { StringDecoder } from "node:string_decoder";

const { version } = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8"));
const clients = ["codex", "claude", "cursor", "vscode", "windsurf", "cline", "generic"];

const HELP = `Feronavi MCP bridge

Usage:
  feronavi-mcp --url <base-url> --token <fero_...>
  FERONAVI_URL=... FERONAVI_TOKEN=... feronavi-mcp

Options:
  --url <url>       Feronavi base URL (default: FERONAVI_URL)
  --endpoint <url>  Complete MCP endpoint (default: FERONAVI_ENDPOINT); exclusive with --url
  --mode <mode>     code (default) or tools; FERONAVI_MODE overrides the default
  --token <token>   API token, fero_... (default: FERONAVI_TOKEN)
  --print-config    Print a client config template and exit
  --client <name>   Template for: codex|claude|cursor|vscode|windsurf|cline|generic
  --help            Show this help
  --version         Show version

Examples:
  npx -y feronavi-mcp --url http://127.0.0.1:3000 --token fero_xxx
  npx -y feronavi-mcp --print-config --client cursor --url ... --token ...

tools uses /api/v1/mcp; code uses /api/v1/mcp/code and requires version 1.
Reverse-proxy base paths are preserved. Code Mode never falls back to tools.
FERONAVI_REQUEST_TIMEOUT_MS sets the request timeout (default: 120000).
`;

function parseArgs(argv) {
  const out = { _: [] };
  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i];
    if (["--url", "--endpoint", "--mode", "--token", "--client"].includes(a)) {
      if (!argv[i + 1] || argv[i + 1].startsWith("--")) throw new Error(`${a} 需要参数`);
      out[a.slice(2)] = argv[++i];
    }
    else if (a === "--print-config") out.printConfig = true;
    else if (a === "--help" || a === "-h") out.help = true;
    else if (a === "--version" || a === "-v") out.version = true;
    else throw new Error("未知参数，请使用 --help 查看用法");
  }
  return out;
}

function configTemplate(client, address, token, mode, addressKind) {
  const env = { [addressKind === "endpoint" ? "FERONAVI_ENDPOINT" : "FERONAVI_URL"]: address, FERONAVI_MODE: mode, FERONAVI_TOKEN: token };
  if (client === "codex") {
    return [
      "[mcp_servers.feronavi]",
      'command = "npx"',
      'args = ["-y", "feronavi-mcp"]',
      "",
      "[mcp_servers.feronavi.env]",
      ...Object.entries(env).map(([key, value]) => `${key} = ${JSON.stringify(value)}`),
    ].join("\n");
  }
  if (client === "vscode") {
    return JSON.stringify({
      servers: {
        feronavi: {
          type: "stdio",
          command: "npx",
          args: ["-y", "feronavi-mcp"],
          env,
        },
      },
    }, null, 2);
  }
  if (client === "cline" || client === "windsurf") {
    return JSON.stringify({
      mcpServers: {
        feronavi: {
          command: "npx",
          args: ["-y", "feronavi-mcp"],
          env,
          disabled: false,
          autoApprove: [],
        },
      },
    }, null, 2);
  }
  if (client === "generic") {
    return JSON.stringify({
      mcpServers: {
        feronavi: {
          command: "npx",
          args: ["-y", "feronavi-mcp", `--${addressKind}`, address, "--mode", mode, "--token", token],
        },
      },
    }, null, 2);
  }
  // Claude Desktop / Cursor / 大多数兼容 mcpServers 的客户端
  return JSON.stringify({
    mcpServers: {
      feronavi: {
        command: "npx",
        args: ["-y", "feronavi-mcp"],
        env,
      },
    },
  }, null, 2);
}

let args;
try {
  args = parseArgs(process.argv.slice(2));
  if (args.client && !clients.includes(args.client)) throw new Error("不支持的客户端，请使用 --help 查看列表");
} catch (error) {
  process.stderr.write(`[feronavi-mcp] ${error.message}\n`); process.exit(2);
}
if (args.help) { process.stdout.write(HELP); process.exit(0); }
if (args.version) { process.stdout.write(`${version}\n`); process.exit(0); }

const mode = args.mode ?? process.env.FERONAVI_MODE ?? "code";
const explicitAddress = args.url !== undefined || args.endpoint !== undefined;
const root = explicitAddress ? args.url : process.env.FERONAVI_URL;
const completeEndpoint = explicitAddress ? args.endpoint : process.env.FERONAVI_ENDPOINT;
if (!["tools", "code"].includes(mode) || (root && completeEndpoint)) {
  process.stderr.write("[feronavi-mcp] mode必须为tools或code，url与endpoint不能同时设置\n"); process.exit(2);
}
const addressKind = completeEndpoint ? "endpoint" : "url";
const baseUrl = String(completeEndpoint || root || "").replace(/\/+$/, "");
const token = String(args.token || process.env.FERONAVI_TOKEN || "");

if (!baseUrl) { process.stderr.write("[feronavi-mcp] 缺少 --url 或 FERONAVI_URL\n"); process.exit(2); }
if (!token) { process.stderr.write("[feronavi-mcp] 缺少 --token 或 FERONAVI_TOKEN\n"); process.exit(2); }
if (!/^https?:\/\//i.test(baseUrl)) { process.stderr.write("[feronavi-mcp] --url 必须以 http:// 或 https:// 开头\n"); process.exit(2); }
try {
  const parsed = new URL(baseUrl);
  if (parsed.username || parsed.password || parsed.search || parsed.hash) throw new Error();
} catch {
  process.stderr.write("[feronavi-mcp] --url 必须是有效地址，不能包含凭据、查询或片段\n"); process.exit(2);
}
if (args.printConfig) {
  process.stdout.write(configTemplate(args.client || "claude", baseUrl, token, mode, addressKind) + "\n");
  process.exit(0);
}
const timeoutMs = Number(process.env.FERONAVI_REQUEST_TIMEOUT_MS ?? 120000);
if (!Number.isSafeInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > 600000) {
  process.stderr.write("[feronavi-mcp] FERONAVI_REQUEST_TIMEOUT_MS 必须为 1..600000 的整数\n"); process.exit(2);
}

const endpoint = addressKind === "endpoint" ? baseUrl : `${baseUrl}/api/v1/mcp${mode === "code" ? "/code" : ""}`;
const headers = {
  authorization: `Bearer ${token}`,
  "content-type": "application/json",
  accept: "application/json, text/event-stream",
  "user-agent": `feronavi-mcp/${version}`,
};

function writeProtocol(value) {
  process.stdout.write(JSON.stringify(value) + "\n");
}

function responseId(message) {
  return message && typeof message === "object" && "id" in message ? message.id : undefined;
}

let codeInitialized = false;
function emit(body, contentType = "", expectedId, request) {
  let matched = expectedId === undefined;
  const deliver = value => {
    if (!value || value.jsonrpc !== "2.0") return;
    if ("id" in value) {
      if (value.id !== expectedId || (!("result" in value) && !("error" in value))) return;
      matched = true;
      if (mode === "code" && request?.method === "initialize") {
        codeInitialized = value.result?.capabilities?.experimental?.feronaviCodeMode?.version === 1;
        if (!codeInitialized && !value.error) value = { jsonrpc: "2.0", id: expectedId, error: { code: -32000, message: "服务端不支持 Code Mode v1；请升级服务端或显式配置 tools 模式" } };
      }
    } else if (!("method" in value)) return;
    writeProtocol(value);
  };
  // 不能靠 body 里是否出现 "data:" 判断：工具返回内容本身可能包含这个字符串。
  if (contentType.includes("text/event-stream")) {
    const events = body.split(/\r?\n\r?\n/u);
    for (const ev of events) {
      const data = ev.split(/\r?\n/)
        .filter((line) => line.startsWith("data:"))
        .map((line) => line.slice(5).trim())
        .join("\n");
      if (!data) continue;
      try { deliver(JSON.parse(data)); } catch { /* 缺少有效响应时向对应请求返回错误。 */ }
    }
  } else {
    try { deliver(JSON.parse(body)); } catch { /* 同上；不把上游内容或凭据写入日志。 */ }
  }
  if (!matched) {
    writeProtocol({ jsonrpc: "2.0", id: expectedId, error: { code: -32000, message: "Feronavi 未返回有效的 MCP 响应" } });
  }
}
const responseBytes = mode === "code" ? 2 * 1024 * 1024 : 16 * 1024 * 1024;
async function boundedBody(res) {
  if (Number(res.headers.get("content-length") ?? 0) > responseBytes) { await res.body?.cancel(); throw Error("response limit"); }
  const chunks = []; let bytes = 0;
  for await (const chunk of res.body ?? []) {
    bytes += chunk.byteLength;
    if (bytes > responseBytes) { await res.body?.cancel().catch(() => {}); throw Error("response limit"); }
    chunks.push(chunk);
  }
  return Buffer.concat(chunks, bytes).toString("utf8");
}

async function forward(message) {
  try {
    if (mode === "code" && !codeInitialized && message.method !== "initialize") {
      const id = responseId(message);
      if (id !== undefined) writeProtocol({ jsonrpc: "2.0", id, error: { code: -32000, message: "Code Mode 尚未完成版本握手；请先 initialize" } });
      return;
    }
    const res = await fetch(endpoint, { method: "POST", headers, body: JSON.stringify(message), signal: AbortSignal.timeout(timeoutMs), redirect: "error" });
    if (!res.ok) {
      await res.body?.cancel();
      const id = responseId(message);
      const unauthorized = res.status === 401;
      const error = { code: unauthorized ? -32001 : -32000,
        message: unauthorized ? "Feronavi 令牌无效、已吊销或已过期" : `Feronavi HTTP ${res.status}` };
      if (id !== undefined) writeProtocol({ jsonrpc: "2.0", id, error });
      else process.stderr.write(`[feronavi-mcp] ${error.message}\n`);
      return;
    }
    const body = await boundedBody(res);
    emit(body, res.headers.get("content-type") ?? "", responseId(message), message);
  } catch (e) {
    const id = responseId(message);
    const detail = e.name === "TimeoutError" ? "Feronavi 请求超时；执行结果未知，请先读取请求状态，不能自动重试" : "Feronavi 连接失败或响应超限；请检查服务与请求状态";
    if (id !== undefined) writeProtocol({ jsonrpc: "2.0", id, error: { code: -32000, message: detail } });
    else process.stderr.write(`[feronavi-mcp] ${detail}\n`);
  }
}

let chain = Promise.resolve(), queued = 0, queuedBytes = 0;
const requestIds = new Map();
const activeCancellations = new Set();
async function cancelCode(rpcId) {
  const id = requestIds.get(JSON.stringify(rpcId));
  if (!id || activeCancellations.has(id)) return;
  if (activeCancellations.size >= 2) { process.stderr.write("[feronavi-mcp] 取消请求过多\n"); return; }
  activeCancellations.add(id);
  try {
    const response = await fetch(`${endpoint}/requests/${encodeURIComponent(id)}/cancel`, { method: "POST", headers, body: "{}", signal: AbortSignal.timeout(Math.min(timeoutMs, 10000)), redirect: "error" });
    await response.body?.cancel();
    if (!response.ok) process.stderr.write(`[feronavi-mcp] 取消未被接受（HTTP ${response.status}）；请读取状态\n`);
  } catch { process.stderr.write("[feronavi-mcp] 取消结果未知；请读取状态\n"); }
  finally { activeCancellations.delete(id); }
}
function acceptLine(line) {
  const trimmed = line.trim();
  if (!trimmed) return;
  let message;
  try { message = JSON.parse(trimmed); }
  catch { process.stderr.write("[feronavi-mcp] 非法 JSON\n"); return; }
  if (!message || message.jsonrpc !== "2.0" || typeof message.method !== "string") { process.stderr.write("[feronavi-mcp] 非法 MCP 消息\n"); return; }
  if (mode === "code" && message.method === "notifications/cancelled") { void cancelCode(message.params?.requestId); return; }
  if (mode === "code" && message.method === "tools/call" && ["code.execute", "code.commit"].includes(message.params?.name)) {
    const key = JSON.stringify(responseId(message));
    if (!requestIds.has(key) && requestIds.size >= 512) { writeProtocol({ jsonrpc: "2.0", id: message.id, error: { code: -32000, message: "本stdio连接请求映射已满，请重新连接" } }); return; }
    const args = message.params.arguments ?? {};
    if (!args || Array.isArray(args) || typeof args !== "object") { writeProtocol({ jsonrpc: "2.0", id: message.id, error: { code: -32602, message: "参数必须是对象" } }); return; }
    const stable = requestIds.get(key) ?? args.requestId ?? randomUUID();
    if (args.requestId !== undefined && args.requestId !== stable) { writeProtocol({ jsonrpc: "2.0", id: message.id, error: { code: -32602, message: "同一请求ID不能更换执行标识" } }); return; }
    requestIds.set(key, stable); args.requestId = stable; message.params.arguments = args;
  }
  const bytes = Buffer.byteLength(trimmed);
  if (queued >= 32 || queuedBytes + bytes > responseBytes * 2) {
    if (responseId(message) !== undefined) writeProtocol({ jsonrpc: "2.0", id: message.id, error: { code: -32000, message: "桥接队列已满" } });
    return;
  }
  queued++; queuedBytes += bytes;
  chain = chain.then(async () => {
    try { await forward(message); } finally { queued--; queuedBytes -= bytes; }
  }).catch(() => process.stderr.write("[feronavi-mcp] 桥接处理失败\n"));
}
const decoder = new StringDecoder("utf8");
const inputBytes = mode === "code" ? 384 * 1024 : 16 * 1024 * 1024;
let pending = "";
process.stdin.on("data", chunk => {
  pending += decoder.write(chunk);
  let newline;
  while ((newline = pending.indexOf("\n")) >= 0) {
    const line = pending.slice(0, newline); pending = pending.slice(newline + 1);
    if (Buffer.byteLength(line) > inputBytes) { process.stderr.write("[feronavi-mcp] 输入超限\n"); process.exit(2); }
    acceptLine(line);
  }
  if (Buffer.byteLength(pending) > inputBytes) { process.stderr.write("[feronavi-mcp] 输入超限\n"); process.exit(2); }
});
process.stdin.on("end", () => { pending += decoder.end(); if (pending.trim()) acceptLine(pending); });
process.stderr.write(`[feronavi-mcp] ${mode}桥已启动，目标 ${endpoint}\n`);

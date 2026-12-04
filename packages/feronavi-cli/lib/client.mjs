import { randomUUID } from "node:crypto";
import { CliError, serviceError, isServiceCode } from "./errors.mjs";
const LIMIT = 2 * 1024 * 1024;
const protocolError = (requestId) =>
  new CliError(
    "PROTOCOL_ERROR",
    "服务端未返回有效 Code Mode v1 响应",
    4,
    requestId,
  );
async function boundedBody(response, requestId) {
  if (Number(response.headers.get("content-length") ?? 0) > LIMIT) {
    await response.body?.cancel();
    throw new CliError("RESPONSE_LIMIT", "服务端响应超过 2MiB", 4, requestId);
  }
  if (!response.body) return "";
  const reader = response.body.getReader(),
    chunks = [];
  let size = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > LIMIT) {
        await reader.cancel();
        throw new CliError(
          "RESPONSE_LIMIT",
          "服务端响应超过 2MiB",
          4,
          requestId,
        );
      }
      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }
  return Buffer.concat(chunks, size).toString("utf8");
}
function rpcValue(body, type, id, requestId) {
  const frames = type.includes("text/event-stream")
    ? body
        .split(/\r?\n\r?\n/u)
        .map((frame) =>
          frame
            .split(/\r?\n/u)
            .filter((line) => line.startsWith("data:"))
            .map((line) => line.slice(5).trim())
            .join("\n"),
        )
        .filter(Boolean)
    : [body];
  let match;
  for (const frame of frames) {
    let value;
    try {
      value = JSON.parse(frame);
    } catch {
      continue;
    }
    if (
      value?.jsonrpc === "2.0" &&
      value.id === id &&
      (Object.hasOwn(value, "result") || Object.hasOwn(value, "error"))
    ) {
      if (match) throw protocolError(requestId);
      match = value;
    }
  }
  if (!match) throw protocolError(requestId);
  if (match.error)
    throw serviceError(
      match.error.data ?? {
        code:
          match.error.code === -32602
            ? "VALIDATION"
            : match.error.code === -32001
              ? "UNAUTHORIZED"
              : "INTERNAL",
      },
      requestId,
    );
  return match.result;
}
export class Client {
  constructor(config, signal) {
    this.config = config;
    this.signal = signal;
    this.initialized = false;
  }
  async http(path, method, body, requestId) {
    const controller = new AbortController(),
      timer = setTimeout(
        () => controller.abort("timeout"),
        this.config.timeout,
      );
    const interrupt = () => controller.abort("interrupt");
    if (this.signal?.aborted) interrupt();
    else this.signal?.addEventListener("abort", interrupt, { once: true });
    try {
      const response = await fetch(this.config.endpoint + path, {
        method,
        headers: {
          authorization: `Bearer ${this.config.token}`,
          "content-type": "application/json",
          accept: "application/json, text/event-stream",
          "user-agent": "feronavi-cli/0.1.0",
        },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
        signal: controller.signal,
        redirect: "error",
      });
      if (!response.ok) {
        if (path.endsWith("/cancel") && response.status !== 401) {
          const body = await boundedBody(response, requestId);
          let value;
          try {
            value = JSON.parse(body);
          } catch {
            value = null;
          }
          const safe = value?.error ?? value;
          if (isServiceCode(safe?.code)) throw serviceError(safe, requestId);
        } else await response.body?.cancel();
        throw new CliError(
          response.status === 401
            ? "UNAUTHORIZED"
            : response.status === 403
              ? "FORBIDDEN"
              : "HTTP_ERROR",
          `服务端 HTTP ${response.status}；请检查权限或请求状态`,
          [401, 403].includes(response.status) ? 3 : 4,
          requestId,
        );
      }
      return {
        body: await boundedBody(response, requestId),
        type: response.headers.get("content-type") ?? "",
      };
    } catch (error) {
      if (error instanceof CliError) throw error;
      if (controller.signal.reason === "interrupt")
        throw new CliError(
          "CANCELLED",
          "请求已中断；请读取请求状态",
          130,
          requestId,
        );
      throw new CliError(
        controller.signal.reason === "timeout" ? "TIMEOUT" : "NETWORK_ERROR",
        "连接失败或请求超时；结果可能未知，请读取请求状态，不能自动重试",
        4,
        requestId,
      );
    } finally {
      clearTimeout(timer);
      this.signal?.removeEventListener("abort", interrupt);
    }
  }
  async rpc(method, params, requestId) {
    const id = randomUUID(),
      message = { jsonrpc: "2.0", id, method, ...(params ? { params } : {}) };
    const response = await this.http("", "POST", message, requestId);
    return rpcValue(response.body, response.type, id, requestId);
  }
  async initialize(requestId) {
    if (this.initialized) return;
    const value = await this.rpc(
      "initialize",
      {
        protocolVersion: "2024-11-05",
        clientInfo: { name: "feronavi-cli", version: "0.1.0" },
        capabilities: {},
      },
      requestId,
    );
    if (value?.capabilities?.experimental?.feronaviCodeMode?.version !== 1)
      throw protocolError(requestId);
    await this.http(
      "",
      "POST",
      { jsonrpc: "2.0", method: "notifications/initialized" },
      requestId,
    );
    this.initialized = true;
  }
  async tool(name, args, requestId) {
    await this.initialize(requestId);
    const result = await this.rpc(
      "tools/call",
      { name, arguments: args },
      requestId,
    );
    let value = result?.structuredContent;
    if (value === undefined) {
      const text = result?.content?.find((item) => item.type === "text")?.text;
      try {
        value = JSON.parse(text);
      } catch {
        throw protocolError(requestId);
      }
    }
    if (result?.isError || value?.error)
      throw serviceError(
        value?.error ?? value,
        requestId ?? value?.execution?.requestId,
      );
    if (!value || typeof value !== "object" || value.version !== 1)
      throw protocolError(requestId);
    if (
      ["code.execute", "code.commit"].includes(name) &&
      (!value.execution ||
        typeof value.execution.status !== "string" ||
        value.execution.requestId !== requestId ||
        !Array.isArray(value.facts) ||
        !Object.hasOwn(value, "result") ||
        !Object.hasOwn(value, "plan"))
    )
      throw protocolError(requestId);
    return value;
  }
  async search(args, requestId) {
    return this.tool("code.search", args, requestId);
  }
  async discover(names, kinds, requestId) {
    for (let offset = 0; offset < names.length; offset += 3) {
      const selected = names.slice(offset, offset + 3),
        value = await this.search({ names: selected }, requestId);
      if (
        !Array.isArray(value.contracts) ||
        selected.some(
          (name) =>
            !value.contracts.some(
              (contract) =>
                contract.name === name &&
                contract.kind === kinds[name] &&
                contract.inputSchema &&
                contract.outputSchema,
            ),
        )
      )
        throw new CliError(
          "CONTRACT_REQUIRED",
          "精确能力契约不存在或类型不匹配",
          1,
          requestId,
        );
    }
  }
  async execute(code, input, requestId = randomUUID()) {
    return this.tool(
      "code.execute",
      { requestId, code, ...(input === undefined ? {} : { input }) },
      requestId,
    );
  }
  async resource(kind, id, requestId) {
    await this.initialize(requestId);
    const uri = `feronavi://code/${kind}/${encodeURIComponent(id)}`,
      value = await this.rpc("resources/read", { uri }, requestId);
    const content = value?.contents?.find(
      (item) => item.uri === uri && item.mimeType === "application/json",
    );
    try {
      const parsed = JSON.parse(content?.text);
      if (parsed?.version !== 1) throw Error();
      return parsed;
    } catch {
      throw protocolError(requestId);
    }
  }
  async cancel(id) {
    await this.initialize(id);
    const response = await this.http(
      `/requests/${encodeURIComponent(id)}/cancel`,
      "POST",
      {},
      id,
    );
    let value;
    try {
      value = JSON.parse(response.body);
    } catch {
      throw protocolError(id);
    }
    if (value?.error || typeof value?.code === "string")
      throw serviceError(value.error ?? value, id);
    if (
      typeof value?.accepted !== "boolean" ||
      typeof value?.prevented !== "boolean" ||
      typeof value?.status !== "string"
    )
      throw protocolError(id);
    return value;
  }
}

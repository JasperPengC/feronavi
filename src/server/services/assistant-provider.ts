/** OpenAI-compatible native SSE adapter. Planning turns never deliver content. */
import { safeOutboundFetch } from "../lib/safe-fetch.ts";
import { createHash } from "node:crypto";
import { emptyUsageAttempt, readProviderUsage, summarizeAssistantUsage, type AssistantUsageAttempt, type AssistantUsage } from "../../shared/assistant-usage.ts";
export interface AssistantHooks {
  check(): Promise<void>;
  delta(text: string): Promise<void>;
  reset(): Promise<void>;
  signal?: AbortSignal;
  minDeltaChars?: number;
  timeoutMs?: number;
  usage?(attempt: AssistantUsageAttempt): Promise<void>;
  beginAttempt?(): Promise<(attempt: AssistantUsageAttempt & { returnedModel?: string; cancelled: boolean }) => Promise<void>>;
}
export interface ProviderCall {
  id: string;
  name: string;
  arguments: string;
}
export interface ProviderMessage {
  role: string;
  content?: string | null;
  tool_call_id?: string;
  tool_calls?: unknown[];
}

function retryDelayMs(attempt: number, retryAfter?: string | null): number | undefined {
  // Equal jitter keeps both retries nonzero and spreads concurrent clients.
  const base = 1000 * 2 ** attempt;
  const backoff = Math.round(base * (0.5 + Math.random() * 0.5));
  if (!retryAfter?.trim()) return backoff;
  const value = retryAfter.trim();
  const requested = /^\d+$/u.test(value) ? Number(value) * 1000
    : /^[a-z]/iu.test(value) ? Date.parse(value) - Date.now() : NaN;
  // Do not shorten a server-requested cooldown to fit our bounded retry window.
  if (requested > 30_000) return undefined;
  return Number.isFinite(requested) ? Math.max(backoff, requested) : backoff;
}

async function waitForRetry(delayMs: number, signal?: AbortSignal): Promise<void> {
  signal?.throwIfAborted();
  await new Promise<void>((resolve, reject) => {
    const aborted = () => {
      clearTimeout(timer);
      signal?.removeEventListener("abort", aborted);
      reject(signal?.reason);
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", aborted);
      resolve();
    }, delayMs);
    signal?.addEventListener("abort", aborted, { once: true });
  });
}

const rejectedExtensions = new Map<string, number>();
const providerConfigurationKey = (config: { baseUrl: string; model: string; apiKey?: string }) => createHash("sha256").update(JSON.stringify([config.baseUrl, config.model, config.apiKey ?? ""])).digest("hex");
/** Capability policy shared with acceptance metadata; never guess private parameters.
 * Explicit rejections expire and are isolated by endpoint, model and credential. */
export function assistantProviderParameters(config: { baseUrl: string; model: string; apiKey?: string }): Record<string, unknown> {
  const key = providerConfigurationKey(config), until = rejectedExtensions.get(key);
  if (until && until > Date.now()) return {};
  rejectedExtensions.delete(key);
  try {
    const url = new URL(config.baseUrl);
    if (url.origin === "https://maas-api.cn-huabei-1.xf-yun.com" && config.model === "spark-x2.6") return { enable_thinking: false };
    // TeleAI Chat Completions reference: Xing4.1-Preview supports this nested
    // switch. Reasoning otherwise shares the bounded 3000-token completion.
    if (url.origin === "https://api-maas.teleai.com.cn" && config.model.toLowerCase() === "xing4.1-preview") return { chat_template_kwargs: { enable_thinking: false } };
  } catch { /* The outbound URL guard reports invalid configuration. */ }
  return {};
}

async function rejectsOptionalParameters(response: Response, parameters: Record<string, unknown>) {
  const reader = response.body?.getReader();
  if (!reader) return false;
  try {
    let text = "", bytes = 0;
    const decoder = new TextDecoder();
    for (;;) {
      const part = await reader.read();
      if (part.done) break;
      bytes += part.value.length;
      if (bytes > 8192) return false;
      text += decoder.decode(part.value, { stream: true });
    }
    const body = JSON.parse(text), error = body?.error ?? body;
    const message = typeof error?.message === "string" ? error.message : typeof body?.detail === "string" ? body.detail : "";
    const param = typeof error?.param === "string" ? error.param : "";
    const unsupported = /unknown|unrecognized|unsupported|not supported|not permitted|not allowed|不支持|未知参数/iu.test(message) || error?.code === "unsupported_parameter";
    return unsupported && Object.keys(parameters).some(name => param === name || param.startsWith(name + ".") || message.includes(name));
  } catch { return false; }
  finally { await reader.cancel().catch(() => {}); reader.releaseLock(); }
}

export async function providerTurn(
  config: { baseUrl: string; apiKey: string; model: string },
  messages: ProviderMessage[],
  tools: unknown[],
  hooks: AssistantHooks,
  fetcher: typeof fetch = (url, init) =>
    safeOutboundFetch(String(url), {
      ...init,
      timeoutMs: hooks.timeoutMs ?? 45000,
    }),
): Promise<{ content: string; calls: ProviderCall[]; usage: number | null; usageDetails: AssistantUsage }> {
  let parameters = assistantProviderParameters(config);
  const attempts: AssistantUsageAttempt[] = [];
  let retryDelay = 0;
  for (let attempt = 0; attempt < 3; attempt++) {
    hooks.signal?.throwIfAborted();
    await hooks.check();
    if (attempt) {
      await waitForRetry(retryDelay, hooks.signal);
      await hooks.check();
      await hooks.reset();
    }
    hooks.signal?.throwIfAborted();
    const meter = emptyUsageAttempt();
    const finishAttempt = await hooks.beginAttempt?.();
    let returnedModel: string | undefined;
    try {
    let response: Response;
    try {
      response = await fetcher(
        `${config.baseUrl.replace(/\/$/u, "")}/chat/completions`,
        {
          method: "POST",
          headers: {
            "content-type": "application/json",
            ...(config.apiKey
              ? { authorization: `Bearer ${config.apiKey}` }
              : {}),
          },
          body: JSON.stringify({
            model: config.model,
            // Some compatible providers require one leading system message.
            // Keep the caller's live execution-state messages intact.
            messages: messages.some((message) => message.role === "system")
              ? [
                  {
                    role: "system",
                    content: messages
                      .filter((message) => message.role === "system")
                      .map((message) => message.content ?? "")
                      .join("\n\n"),
                  },
                  ...messages.filter((message) => message.role !== "system"),
                ]
              : messages,
            stream: true,
            ...parameters,
            stream_options: { include_usage: true },
            max_tokens: 3000,
            ...(tools.length ? { tools, tool_choice: "auto" } : {}),
          }),
          signal: AbortSignal.any([
            AbortSignal.timeout(hooks.timeoutMs ?? 45000),
            ...(hooks.signal ? [hooks.signal] : []),
          ]),
        },
      );
    } catch (error) {
      if (hooks.signal?.aborted) throw error;
      if (
        attempt < 2 &&
        (error instanceof TypeError ||
          ["TimeoutError", "AbortError"].includes((error as Error).name))
      ) {
        retryDelay = retryDelayMs(attempt)!;
        continue;
      }
      throw new Error("模型服务暂不可用", { cause: error });
    }
    if (!response.ok) {
      if (attempt < 2 && [400, 422].includes(response.status) && Object.keys(parameters).length && await rejectsOptionalParameters(response, parameters)) {
        if (rejectedExtensions.size >= 128) rejectedExtensions.delete(rejectedExtensions.keys().next().value!);
        rejectedExtensions.set(providerConfigurationKey(config), Date.now() + 15 * 60_000);
        parameters = {};
        retryDelay = 0;
        continue;
      }
      await response.body?.cancel();
      if (
        attempt < 2 &&
        (response.status === 408 ||
          response.status === 429 ||
          response.status >= 500)
      ) {
        const delay = retryDelayMs(attempt, response.headers.get("retry-after"));
        if (delay !== undefined) {
          retryDelay = delay;
          continue;
        }
      }
      throw new Error("模型服务暂不可用", {
        cause: { status: response.status },
      });
    }
    const reader = response.body?.getReader();
    if (!reader) throw new Error("模型没有返回数据");
    let buffer = "",
      content = "",
      pending = "",
      bytes = 0,
      payloadBytes = 0,
      done = false,
      lengthExceeded = false;
    const calls = new Map<number, ProviderCall>();
    const tokenLimitError = () => new Error("模型回答达到长度限制", { cause: {
      code: "TOKEN_LIMIT", emptyFinal: !content.trim() && calls.size === 0,
      usageKnown: meter.inputTokens !== null && meter.outputTokens !== null && meter.totalTokens !== null,
    } });
    try {
      const decoder = new TextDecoder();
      for (;;) {
        const part = await reader.read();
        if (part.done) break;
        bytes += part.value.length;
        if (bytes > 2 * 1024 * 1024)
          throw new Error("模型响应超出限制", {
            cause: { code: "RESPONSE_LIMIT" },
          });
        buffer += decoder.decode(part.value, { stream: true });
        buffer = buffer.replace(/\r\n/gu, "\n");
        let boundary: number;
        while ((boundary = buffer.indexOf("\n\n")) >= 0) {
          const frame = buffer.slice(0, boundary);
          if (Buffer.byteLength(frame) > 500000) throw new Error("模型响应超出限制", { cause: { code: "RESPONSE_LIMIT" } });
          buffer = buffer.slice(boundary + 2);
          const data = frame
            .split("\n")
            .filter((l) => l.startsWith("data:"))
            .map((l) => l.slice(5).trimStart())
            .join("\n");
          if (!data) continue;
          if (data === "[DONE]") {
            done = true;
            break;
          }
          const parsed = JSON.parse(data) as {
            usage?: Record<string, unknown>;
            model?: string;
            choices?: {
              finish_reason?: string;
              delta?: {
                content?: string;
                reasoning_content?: string;
                tool_calls?: {
                  index: number;
                  id?: string;
                  function?: { name?: string; arguments?: string };
                }[];
              };
            }[];
          };
          if (typeof parsed.model === "string") returnedModel = parsed.model.slice(0, 120);
          if (parsed.usage && typeof parsed.usage === "object") readProviderUsage(meter, parsed.usage);
          // Compatible providers send usage after the terminal choice frame.
          // Drain that bounded tail before rejecting a truncated response.
          if (lengthExceeded) continue;
          if (parsed.choices?.[0]?.finish_reason === "length") lengthExceeded = true;
          const delta = parsed.choices?.[0]?.delta;
          // SSE repeats IDs and envelope metadata for each token. Bound both
          // transport bytes and accumulated content independently.
          payloadBytes += Buffer.byteLength(delta?.content ?? "") + Buffer.byteLength(delta?.reasoning_content ?? "");
          for (const call of delta?.tool_calls ?? []) payloadBytes += Buffer.byteLength(call.function?.arguments ?? "") + Buffer.byteLength(call.function?.name ?? "") + Buffer.byteLength(call.id ?? "");
          if (payloadBytes > 500000) throw new Error("模型响应超出限制", { cause: { code: "RESPONSE_LIMIT" } });
          for (const call of delta?.tool_calls ?? []) {
            const current = calls.get(call.index) ?? {
              id: "",
              name: "",
              arguments: "",
            };
            current.id += call.id ?? "";
            current.name += call.function?.name ?? "";
            current.arguments += call.function?.arguments ?? "";
            if (calls.size >= 32 && !calls.has(call.index))
              throw Error("工具数量超限", {
                cause: { code: "TOOL_RESPONSE_LIMIT" },
              });
            calls.set(call.index, current);
          }
          if (delta?.content) {
            content += delta.content;
            if (!tools.length && !lengthExceeded) {
              pending += delta.content;
              if (pending.length >= (hooks.minDeltaChars ?? 1)) {
                await hooks.check();
                await hooks.delta(pending);
                pending = "";
              }
            }
          }
        }
        if (Buffer.byteLength(buffer) > 500000) throw new Error("模型响应超出限制", { cause: { code: "RESPONSE_LIMIT" } });
        if (done) break;
      }
      if (lengthExceeded) throw tokenLimitError();
      if (!done)
        throw new TypeError("network stream interrupted", {
          cause: { code: "INCOMPLETE_STREAM" },
        });
      if (pending) {
        await hooks.check();
        await hooks.delta(pending);
      }
      meter.outcome = "completed";
      const usageDetails = summarizeAssistantUsage([...attempts, meter]);
      return { content, calls: [...calls.values()], usage: usageDetails.totalTokens, usageDetails };
    } catch (error) {
      if (lengthExceeded) throw tokenLimitError();
      if (
        attempt < 2 &&
        !hooks.signal?.aborted &&
        (error instanceof TypeError ||
          ["TimeoutError", "AbortError"].includes((error as Error).name))
      ) {
        retryDelay = retryDelayMs(attempt)!;
        continue;
      }
      throw error;
    } finally {
      await reader.cancel().catch(() => {});
    }
    } finally {
      if (finishAttempt) {
        try { await finishAttempt({ ...meter, returnedModel, cancelled: hooks.signal?.aborted === true }); }
        catch { console.warn("[ai-usage] 模型调用结算未完成"); }
      }
      attempts.push(meter);
      await hooks.usage?.({ ...meter });
    }
  }
  throw new Error("模型服务暂不可用");
}

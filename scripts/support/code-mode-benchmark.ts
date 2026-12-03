import { createHash } from "node:crypto";
import { summarizeAssistantUsage, type AssistantUsage, type AssistantUsageAttempt } from "../../src/shared/assistant-usage.ts";
import type { ProviderMessage } from "../../src/server/services/assistant-provider.ts";
import type { CodeJson, CodePlanReference, CodePlanState } from "../../src/shared/code-mode.ts";

/** Retrieve the same permission-filtered planning context that the assistant uses. */
export async function readBenchmarkCodeDiscovery(
  request: string,
  search: (query: string) => Promise<{ isError?: boolean; structuredContent?: Record<string, unknown> }>,
): Promise<ProviderMessage | null> {
  const query = request.replace(/[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}/giu, " ").slice(0, 500).trim();
  if (!query) return null;
  const response = await search(query);
  const discovery = response.structuredContent;
  if (response.isError || !discovery || !Array.isArray(discovery.candidates) || !Array.isArray(discovery.contracts)) return null;
  if (!discovery.candidates.length && !discovery.contracts.length) return null;
  return { role: "system", content: JSON.stringify({
    type: "assistant_code_discovery",
    candidates: discovery.candidates,
    contracts: discovery.contracts,
    schemaHint: discovery.schemaHint,
  }) };
}
/** Commit returns a status summary. Only a subsequent authorized resource read
 * supplies the durable, verified business outputs needed for fresh readback. */
export async function readBenchmarkCommittedPlan(options: {
  plan: CodePlanReference;
  read(): Promise<CodePlanState>;
}) {
  const state = await options.read();
  const document = state.document;
  if (state.status !== "succeeded" || state.hash !== options.plan.hash || document?.id !== options.plan.planId
    || document.version !== options.plan.version || !document.steps.length || state.steps.length !== document.steps.length
    || state.steps.some((step, index) => step.stepId !== document.steps[index]?.stepId)) {
    throw Object.assign(new Error("提交后读取的计划身份或状态不匹配"), { code: "BENCHMARK_PLAN_STATE_MISMATCH" });
  }
  const steps = state.steps.map(step => {
    const result = step.result;
    if (step.status !== "succeeded" || step.verification !== "verified" || step.error
      || !result || typeof result !== "object" || Array.isArray(result) || !Object.hasOwn(result, "output")) {
      throw Object.assign(new Error("提交后步骤没有经验证的执行结果"), { code: "BENCHMARK_PLAN_OUTPUT_UNAVAILABLE" });
    }
    return { stepId: step.stepId, output: (result as Record<string, CodeJson>).output! };
  });
  return { planId: options.plan.planId, version: options.plan.version, hash: state.hash, steps };
}
/** A planning budget cannot consume the user-facing answer stage. The caller
 * meters every turn and retains all original business evidence. */
export async function deliverBenchmarkAnswer(options: {
  messages: ProviderMessage[];
  turn(messages: ProviderMessage[], tools: []): Promise<{ content: string; calls: readonly unknown[] }>;
}) {
  const history = [...options.messages, { role: "system" as const, content: "规划阶段已结束，现在只依据已取得的实时工具回执给出用户可见的最终正文，遵循原问题的JSON格式。此阶段没有工具，不声明任何新执行；依据缺失时明确未知，不能猜测数量或将已完成的业务改成0/false。" }];
  for (let attempt = 0; attempt < 2; attempt++) {
    const result = await options.turn(history, []);
    if (result.calls.length) {
      if (attempt === 1) throw Object.assign(new Error("最终阶段持续返回未执行工具调用"), { code: "BENCHMARK_FINAL_TOOL_CALL" });
      history.push({ role: "system", content: "上一回复的工具调用未执行，附带正文也不能作为新业务依据。最终阶段没有任何工具；现在只依据先前已经取得的实时回执，按原问题格式输出可见正文，不输出工具调用、函数参数或脚本，缺失事实明确未知。" });
      continue;
    }
    if (result.content.trim()) return result.content;
    history.push({ role: "system", content: "上一回复没有可见正文；仅依据原始实时回执按原问题格式交付答案，不输出内部推理或工具调用。" });
  }
  throw Object.assign(new Error("最终阶段持续没有可见正文"), { code: "BENCHMARK_EMPTY_ANSWER" });
}
/** Reject undeclared names without executing guesses or retaining arbitrary model text. */
export function benchmarkToolName(providerName: string, names: ReadonlyMap<string, string>) {
  const name = names.get(providerName);
  if (name && /^(integration|webhook|im|system|rag|agent)\./u.test(name)) return {
    name: null,
    error: { code: "BENCHMARK_TOOL_BLOCKED", message: "本次客户端只验收当前项目的外部平台业务，不调用集成、系统、RAG或其他Agent入口。业务写入由当前客户端取得测试用户确认；请直接使用本入口的业务工具或Code计划。", details: { toolName: name } },
    diagnostic: { code: "BENCHMARK_TOOL_BLOCKED", toolName: name },
  };
  if (name) return { name };
  const normalized = providerName.toLowerCase().replace(/[_.-]/gu, "");
  const matches = [...names].filter(([alias, canonical]) => providerName.includes(alias) || providerName.includes(canonical)
    || alias.toLowerCase().replace(/[_.-]/gu, "") === normalized).slice(0, 6);
  return {
    name: null,
    error: { code: "NOT_FOUND", message: "工具名未在当前tools/list目录注册。请使用已声明的function名称，逐项调用；不要猜测名称或包裹多个调用。", details: { availableNames: matches.map(([alias]) => alias) } },
    diagnostic: { code: "NOT_FOUND", nameHash: createHash("sha256").update(providerName).digest("hex"), catalogueMatches: matches.map(([, canonical]) => canonical) },
  };
}
/** Observe transport boundaries without retaining model text, URLs or errors. */
export function observeBenchmarkStream(response: Response, signal?: AbortSignal) {
  const started = performance.now();
  const record = { status: response.status, frames: 0, usageEvents: 0, finishReason: null as string | null,
    doneMarker: false, streamClosed: false, malformedFrames: 0, contentCharacters: 0, reasoningCharacters: 0,
    toolCallDeltas: 0, transportBytes: 0, elapsedMs: 0, firstByteMs: null as number | null,
    termination: "pending", abortType: null as string | null, errorType: null as string | null };
  const classify = (error: unknown) => error instanceof Error && ["TimeoutError", "AbortError", "TypeError", "Error"].includes(error.name) ? error.name : "other";
  const finish = (termination: string, error?: unknown) => {
    record.elapsedMs = Math.round(performance.now() - started);
    record.termination = signal?.aborted ? "aborted" : termination;
    if (signal?.aborted) record.abortType = classify(signal.reason);
    if (error) record.errorType = classify(error);
  };
  if (!response.body) { finish("closed-without-done"); return { response, record }; }
  const reader = response.body.getReader(), decoder = new TextDecoder(); let buffer = "";
  const body = new ReadableStream<Uint8Array>({
    async pull(controller) {
      try {
        const part = await reader.read();
        if (part.done) {
          record.streamClosed = true; finish(record.doneMarker ? "completed" : "closed-without-done");
          buffer = ""; reader.releaseLock(); controller.close(); return;
        }
        record.firstByteMs ??= Math.round(performance.now() - started);
        record.transportBytes += part.value.byteLength;
        buffer += decoder.decode(part.value, { stream: true }); buffer = buffer.replace(/\r\n/gu, "\n");
        let boundary: number;
        while ((boundary = buffer.indexOf("\n\n")) >= 0) {
          const frame = buffer.slice(0, boundary); buffer = buffer.slice(boundary + 2);
          const data = frame.split("\n").filter(line => line.startsWith("data:")).map(line => line.slice(5).trimStart()).join("\n");
          if (!data) continue;
          record.frames++;
          if (data === "[DONE]") { record.doneMarker = true; continue; }
          try {
            const value = JSON.parse(data);
            if (value.usage) record.usageEvents++;
            const delta = value.choices?.[0]?.delta;
            if (typeof delta?.content === "string") record.contentCharacters += delta.content.length;
            if (typeof delta?.reasoning_content === "string") record.reasoningCharacters += delta.reasoning_content.length;
            if (Array.isArray(delta?.tool_calls)) record.toolCallDeltas += delta.tool_calls.length;
            const reason = value.choices?.[0]?.finish_reason;
            if (reason) record.finishReason = ["stop", "length", "tool_calls", "content_filter"].includes(reason) ? reason : "other";
          } catch { record.malformedFrames++; }
        }
        if (buffer.length > 500000) buffer = "";
        controller.enqueue(part.value);
      } catch (error) { finish("stream-error", error); buffer = ""; reader.releaseLock(); controller.error(error); }
    },
    async cancel(reason) {
      finish(record.doneMarker ? "completed" : "consumer-cancelled"); buffer = "";
      try { await reader.cancel(reason); } finally { reader.releaseLock(); }
    },
  }, { highWaterMark: 0 });
  return { response: new Response(body, { status: response.status, statusText: response.statusText, headers: response.headers }), record };
}
/** Bounded provider diagnostics; no raw body, request IDs or arbitrary headers. */
export async function readBenchmarkRateLimit(response: Response) {
  const headers: Record<string, string> = {};
  for (const name of ["retry-after", "x-ratelimit-limit-requests", "x-ratelimit-limit-tokens", "x-ratelimit-remaining-requests", "x-ratelimit-remaining-tokens", "x-ratelimit-reset-requests", "x-ratelimit-reset-tokens"]) {
    const value = response.headers.get(name);
    if (value && value.length <= 64 && /^\d+(?:\.\d+)?(?:ms|s|m|h|d)?$/u.test(value)) headers[name] = value;
    else if (name === "retry-after" && value && /^\w{3}, \d{2} \w{3} \d{4} [\d:]{8} GMT$/u.test(value) && Number.isFinite(Date.parse(value))) headers[name] = new Date(value).toISOString();
  }
  let bodyParsed = false, bodyLimited = false, code: string | null = null;
  const classes: string[] = [], reader = response.body?.getReader();
  try {
    let body = "", bytes = 0;
    const decoder = new TextDecoder();
    if (reader) for (;;) {
      const part = await reader.read();
      if (part.done) break;
      bytes += part.value.byteLength;
      if (bytes > 16_384) { bodyLimited = true; break; }
      body += decoder.decode(part.value, { stream: true });
    }
    if (!bodyLimited) {
      body += decoder.decode();
      const value = JSON.parse(body), error = value?.error ?? value;
      const hint = [error?.code, error?.type, error?.message].filter(value => typeof value === "string").join(" ");
      if (["insufficient_quota", "rate_limit_exceeded", "rate_limit_error", "billing_hard_limit_reached"].includes(error?.code)) code = error.code;
      for (const [name, pattern] of [
        ["billingOrQuota", /insufficient[_\s-]*(?:balance|quota)|quota.*(?:exhaust|exceed)|余额不足|欠费|额度用尽/iu],
        ["requestRate", /rate[_\s-]*limit|too many requests|请求.*频繁/iu],
        ["tokenRate", /tokens per minute|\bTPM\b|token.*(?:rate|limit)/iu],
        ["concurrency", /concurren|并发/iu],
        ["context", /context.*(?:length|limit)|上下文/iu],
      ] as const) if (pattern.test(hint)) classes.push(name);
      bodyParsed = true;
    }
  } catch { /* Unrecognized/invalid provider bodies remain private. */ }
  finally { await reader?.cancel().catch(() => {}); reader?.releaseLock(); }
  return { status: response.status, headers, code, classes, bodyParsed, bodyLimited };
}
/** Semantic result validation and paired measurements; never evaluate model text. */
export function parseBenchmarkAnswer(answer: string, keys?: readonly string[]) {
  const objects: string[] = [];
  let depth = 0, start = -1, quoted = false, escaped = false;
  for (let index = 0; index < answer.length; index++) {
    const char = answer[index];
    if (quoted) {
      if (escaped) escaped = false;
      else if (char === "\\") escaped = true;
      else if (char === '"') quoted = false;
      continue;
    }
    if (char === '"' && depth) quoted = true;
    else if (char === "{") { if (!depth) start = index; depth++; }
    else if (char === "}" && depth && !--depth) objects.push(answer.slice(start, index + 1));
  }
  const parse = (text: string) => {
    try {
      const value = JSON.parse(text) as Record<string, unknown>;
      return value !== null && typeof value === "object" && !Array.isArray(value) ? value : null;
    } catch { return null; }
  };
  for (let index = objects.length - 1; index >= 0; index--) {
    const object = objects[index]!;
    const json = parse(object), simple = json ?? parse(object.replace(/'([A-Za-z][A-Za-z0-9_]*)'\s*:/gu, '"$1":'));
    if (!simple || keys?.some(key => !Object.hasOwn(simple, key))) continue;
    return { value: simple, format: !json ? "single-quoted-keys" : index === objects.length - 1 ? "json" : "json-with-trailing-metadata" } as const;
  }
  return { value: null, format: "invalid" } as const;
}
export interface BenchmarkRow {
  surface: "assistant" | "external";
  scenario: "simple" | "progress" | "coverage" | "failures" | "create";
  group: number;
  mode: "tools" | "code";
  model: string;
  fixtureHash: string;
  correct: boolean;
  reads: BenchmarkRead[];
  cacheClass: "uncached" | "cached" | "unknown";
  elapsedMs: number;
  confirmationMs?: number;
  usage: { complete: boolean; inputTokens: number | null; outputTokens: number | null; totalTokens: number | null };
  efficiencyUsage?: AssistantUsage;
  stability?: ReturnType<typeof summarizeBenchmarkUsage>["stability"];
  disposition?: BenchmarkRunDisposition;
  plannedModes?: readonly BenchmarkRow["mode"][];
}
/** Keep operational accounting intact; only explicitly observed transport failures leave the efficiency ledger. */
export function summarizeBenchmarkUsage(attempts: readonly AssistantUsageAttempt[], transportFailures: readonly number[]) {
  const excluded = new Set(transportFailures);
  if (excluded.size !== transportFailures.length || transportFailures.some(index => !Number.isSafeInteger(index) || index < 0 || index >= attempts.length || attempts[index]!.outcome !== "failed")) throw new Error("网络失败必须对应唯一的失败尝试");
  const known = (attempt: AssistantUsageAttempt) => [attempt.inputTokens, attempt.outputTokens, attempt.totalTokens].every(value => typeof value === "number" && Number.isSafeInteger(value) && value >= 0);
  const retained = attempts.filter((_, index) => !excluded.has(index));
  const efficiencyUsage = summarizeAssistantUsage(retained);
  efficiencyUsage.complete = retained.some(attempt => attempt.outcome === "completed") && retained.every(known)
    && [efficiencyUsage.inputTokens, efficiencyUsage.outputTokens, efficiencyUsage.totalTokens].every(value => value !== null);
  if (!retained.every(attempt => attempt.cachedInputTokens !== null)) efficiencyUsage.cachedInputTokens = null;
  const all = summarizeAssistantUsage(attempts), excludedUsage = summarizeAssistantUsage(attempts.filter((_, index) => excluded.has(index)));
  return { efficiencyUsage, stability: { attempts: attempts.length, failedAttempts: attempts.filter(attempt => attempt.outcome === "failed").length,
    excludedTransportAttempts: excluded.size, unknownUsageAttempts: attempts.filter(attempt => !known(attempt)).length,
    excludedKnownTokens: excludedUsage.totalTokens, allAttemptsUsageComplete: attempts.length > 0 && attempts.every(known), allAttemptsKnownTokens: all.totalTokens } };
}
/** Recorded only from successful host evidence or MCP replies, never model text. */
export interface BenchmarkRead { toolName: string; phase: string; success: boolean; afterConfirmation: boolean; identity?: string }
export interface BenchmarkProviderObservation {
  status?: number;
  transportError?: string;
  transportDiagnostic?: ReturnType<typeof benchmarkTransportError>;
  stream?: Pick<ReturnType<typeof observeBenchmarkStream>["record"], "doneMarker" | "streamClosed" | "malformedFrames" | "finishReason" | "transportBytes" | "errorType" | "termination">;
}
const transportErrorNames = new Set(["TypeError", "Error", "TimeoutError", "AbortError", "AggregateError", "SocketError", "ConnectTimeoutError", "HeadersTimeoutError", "BodyTimeoutError"]);
const transportErrorCodes = new Set(["ECONNRESET", "ECONNREFUSED", "ENOTFOUND", "EAI_AGAIN", "ETIMEDOUT", "ENETUNREACH", "EHOSTUNREACH", "EPIPE", "UND_ERR_CONNECT_TIMEOUT", "UND_ERR_HEADERS_TIMEOUT", "UND_ERR_BODY_TIMEOUT", "UND_ERR_SOCKET", "UND_ERR_DESTROYED", "CERT_HAS_EXPIRED", "ERR_TLS_CERT_ALTNAME_INVALID", "ERR_SSL_WRONG_VERSION_NUMBER", "ERR_SSL_TLSV1_ALERT_INTERNAL_ERROR", "ABORT_ERR"]);
interface BenchmarkTransportError { type: string; code?: string; cause?: BenchmarkTransportError; errors?: (BenchmarkTransportError | undefined)[] }
/** Preserve leaf-level connection evidence without raw messages, URLs or credentials. */
export function benchmarkTransportError(error: unknown, depth = 0): BenchmarkTransportError | undefined {
  if (!error || typeof error !== "object" || depth >= 4) return undefined;
  const value = error as { name?: string; code?: string; cause?: unknown; errors?: unknown[] };
  return { type: transportErrorNames.has(value.name ?? "") ? value.name! : "other",
    ...(transportErrorCodes.has(value.code ?? "") ? { code: value.code } : {}),
    ...(value.cause ? { cause: benchmarkTransportError(value.cause, depth + 1) } : {}),
    ...(Array.isArray(value.errors) ? { errors: value.errors.slice(0, 4).map(child => benchmarkTransportError(child, depth + 1)) } : {}) };
}
export type BenchmarkRunDisposition = "pass" | "skip-transport" | "stop";
const benchmarkSurfaces = ["external", "assistant"] as const;
const benchmarkScenarios = ["coverage", "failures", "create", "progress", "simple"] as const;
/** Finish platform MCP scenarios before the separately selectable built-in assistant. */
export function planBenchmarkPairs(options: { groups: number; surface?: string; scenario?: string; mode?: string }) {
  if (!Number.isSafeInteger(options.groups) || options.groups < 1 || options.groups > 5) throw new Error("基准组数必须为1到5");
  for (const [selected, valid] of [[options.surface, benchmarkSurfaces], [options.scenario, benchmarkScenarios], [options.mode, ["tools", "code"]]] as const) {
    if (selected && !(valid as readonly string[]).includes(selected)) throw new Error("基准入口、场景或模式选择无效");
  }
  const schedule: { surface: BenchmarkRow["surface"]; scenario: BenchmarkRow["scenario"]; group: number; modes: BenchmarkRow["mode"][] }[] = [];
  for (const surface of benchmarkSurfaces) for (const scenario of benchmarkScenarios) for (let group = 0; group < options.groups; group++) {
    if (options.surface && options.surface !== surface || options.scenario && options.scenario !== scenario) continue;
    const modes = ((group % 2 ? ["code", "tools"] : ["tools", "code"]) as BenchmarkRow["mode"][]).filter(mode => !options.mode || options.mode === mode);
    schedule.push({ surface, scenario, group, modes });
  }
  return schedule;
}
/** Incomplete isolated writes may follow a disconnect; malformed or duplicate writes never qualify. */
export function validateBenchmarkCreation(items: readonly { id: string; title: string; type: string; parentId: string | null }[], taskReturned: boolean) {
  const parents = items.filter(item => item.title === "基准父任务"), children = items.filter(item => item.title === "基准子任务");
  const parent = parents[0], child = children[0];
  const linked = !!parent && !!child && child.parentId === parent.id;
  const valid = items.length === parents.length + children.length && parents.length <= 1 && children.length <= 1
    && (!parent || parent.type === "TASK" && parent.parentId === null)
    && (!child || child.type === "SUBTASK" && linked);
  const complete = valid && items.length === 2;
  return { complete, partial: valid && items.length > 0 && !complete, blockingFailure: !valid || taskReturned && !complete,
    itemCount: items.length, parentCount: parents.length, childCount: children.length, linked };
}
/** Predetermined pairs run once; a transport gap never becomes an automatic paid refill. */
export async function runBenchmarkPairs<T extends { modes: readonly BenchmarkRow["mode"][] }>(pairs: readonly T[], run: (pair: T, mode: BenchmarkRow["mode"]) => Promise<BenchmarkRunDisposition>) {
  let consecutiveSkippedPairs = 0;
  for (const pair of pairs) {
    if (!pair.modes.length) continue;
    let skipped = false;
    for (const mode of pair.modes) {
      const disposition = await run(pair, mode);
      if (disposition === "stop") throw new Error("配对出现业务、正确性或成功流程计量问题，本批已停止并保留记录");
      if (disposition === "skip-transport") { skipped = true; break; }
    }
    consecutiveSkippedPairs = skipped ? consecutiveSkippedPairs + 1 : 0;
    if (consecutiveSkippedPairs >= 3) throw new Error("连续3组传输失败，本批已停止；不继续请求或自动补样");
  }
}
/** A prior recovered network error must never hide a later business or accounting error. */
export function benchmarkRunDisposition(run: { correct: boolean; usageComplete: boolean; runFailed: boolean; blockingFailure: boolean; rateLimited: boolean; cancelled?: boolean;
  attempts: readonly AssistantUsageAttempt[]; observations: readonly BenchmarkProviderObservation[] }): BenchmarkRunDisposition {
  if (run.cancelled || run.rateLimited || run.observations.some(observation => observation.status === 429) || run.blockingFailure) return "stop";
  if (run.correct) return run.usageComplete && !run.runFailed ? "pass" : "stop";
  if (!run.runFailed || !run.attempts.length || run.attempts.length !== run.observations.length) return "stop";
  if (run.attempts.some(attempt => attempt.outcome === "completed"
    && [attempt.inputTokens, attempt.outputTokens, attempt.totalTokens].some(value => typeof value !== "number" || !Number.isSafeInteger(value) || value < 0))) return "stop";
  return run.attempts.at(-1)!.outcome === "failed" && isBenchmarkTransportFailure(run.observations.at(-1)) ? "skip-transport" : "stop";
}
export function summarizeBenchmarkSkips(rows: readonly BenchmarkRow[]) {
  const pairs = new Map<string, BenchmarkRow[]>();
  for (const row of rows) { const key = `${row.surface}/${row.scenario}/${row.group}`; pairs.set(key, [...pairs.get(key) ?? [], row]); }
  const skipped = [...pairs.values()].filter(pair => pair.some(row => row.disposition === "skip-transport")).map(pair => {
    const first = pair[0]!, attemptedModes = pair.map(row => row.mode);
    return { surface: first.surface, scenario: first.scenario, group: first.group, attemptedModes,
      unattemptedModes: (first.plannedModes ?? ["tools", "code"] as const).filter(mode => !attemptedModes.includes(mode)) };
  });
  return { policy: "skip-terminal-transport-pair-v1", skippedArms: rows.filter(row => row.disposition === "skip-transport").length,
    excludedPairs: skipped.length, unattemptedPartners: skipped.reduce((sum, pair) => sum + pair.unattemptedModes.length, 0), pairs: skipped };
}
export function isBenchmarkTransportFailure(observation?: BenchmarkProviderObservation) {
  if (!observation) return false;
  if (["TypeError", "TimeoutError", "AbortError"].includes(observation.transportError ?? "")) return true;
  if (observation.status === 408 || observation.status === 429 || observation.status !== undefined && observation.status >= 500) return true;
  const stream = observation.stream;
  return !!stream && !stream.doneMarker && stream.malformedFrames === 0 && !["length", "content_filter"].includes(stream.finishReason ?? "")
    && stream.transportBytes <= 2 * 1024 * 1024
    && (stream.streamClosed || stream.termination === "stream-error" || stream.termination === "aborted");
}
export const CODE_BENCHMARK_VALIDATION_VERSION = "quality-v4-complete-coverage";
/** Only call this for a host-produced reply bound to its actual invocation. */
export function benchmarkReadsFromHostReply(tool: { name: string; kind: "read" | "write" | "code" }, reply: unknown, afterConfirmation: boolean): BenchmarkRead[] {
  if (!reply || typeof reply !== "object" || Array.isArray(reply)) return [];
  const value = reply as Record<string, unknown>;
  if (tool.kind === "code") {
    if (!Array.isArray(value.facts)) return [];
    return value.facts.flatMap((fact: Record<string, unknown>) => fact && fact.phase === "read" && !fact.error && typeof fact.toolName === "string"
      && typeof fact.bytes === "number" && Number.isSafeInteger(fact.bytes) && fact.bytes >= 0
      ? [{ toolName: fact.toolName, phase: "read", success: true, afterConfirmation, identity: typeof fact.parametersHash === "string" ? fact.parametersHash : undefined }] : []);
  }
  if (tool.kind !== "read" || value.error) return [];
  const entity = tool.name === "workitem.get" && value.workItem && typeof value.workItem === "object" ? value.workItem as Record<string, unknown> : value;
  const identity = typeof entity.id === "string" ? createHash("sha256").update(JSON.stringify([tool.name, entity.projectId ?? null, entity.id])).digest("hex") : undefined;
  return [{ toolName: tool.name, phase: "read", success: true, afterConfirmation, identity }];
}
export function hasBenchmarkReadEvidence(scenario: BenchmarkRow["scenario"], reads: readonly BenchmarkRead[]) {
  const successful = reads.filter(read => read.success && read.phase === "read");
  if (scenario === "create") {
    const verified = successful.filter(read => read.afterConfirmation);
    return verified.some(read => read.toolName === "workitem.children")
      || new Set(verified.filter(read => read.toolName === "workitem.get" && read.identity).map(read => read.identity)).size >= 2;
  }
  if (scenario === "coverage" && new Set(successful.filter(read => read.toolName === "testCase.get" && read.identity).map(read => read.identity)).size < 2) return false;
  const required = scenario === "coverage" ? ["requirementChange.context", "testCase.get"]
    : scenario === "failures" ? ["testPlan.report", "testRun.get"] : ["workitem.list"];
  return required.every(name => successful.some(read => read.toolName === name));
}
function stats(values: number[]) {
  const sorted = values.toSorted((a, b) => a - b), middle = Math.floor(sorted.length / 2);
  return { count: sorted.length, median: sorted.length ? sorted.length % 2 ? sorted[middle]! : (sorted[middle - 1]! + sorted[middle]!) / 2 : null,
    min: sorted[0] ?? null, max: sorted.at(-1) ?? null };
}
function measuredUsage(row: BenchmarkRow): boolean {
  const usage = row.efficiencyUsage ?? row.usage;
  return usage.complete && [usage.inputTokens, usage.outputTokens, usage.totalTokens]
    .every(value => typeof value === "number" && Number.isSafeInteger(value) && value >= 0)
    && usage.totalTokens! > 0;
}
function verifiedAnswer(row: BenchmarkRow) { return (!row.disposition || row.disposition === "pass") && row.correct && hasBenchmarkReadEvidence(row.scenario, row.reads ?? []); }
export function summarizeCodeBenchmark(rows: readonly BenchmarkRow[]) {
  const byPair = new Map<string, BenchmarkRow[]>();
  for (const row of rows) {
    const key = `${row.surface}/${row.scenario}/${row.group}`;
    byPair.set(key, [...byPair.get(key) ?? [], row]);
  }
  const pairs = [...byPair.values()].map(arms => {
    const tools = arms.find(row => row.mode === "tools"), code = arms.find(row => row.mode === "code"), first = arms[0]!;
    const measured = [tools, code].every(row => row && verifiedAnswer(row) && measuredUsage(row));
    const matched = !!tools && !!code && arms.length === 2 && tools.model === code.model && tools.fixtureHash === code.fixtureHash;
    const cachePair = `${tools?.cacheClass ?? "missing"}/${code?.cacheClass ?? "missing"}`;
    const comparable = matched && measured && tools!.cacheClass !== "unknown" && tools!.cacheClass === code!.cacheClass;
    return { surface: first.surface, scenario: first.scenario, group: first.group, cachePair, matched, comparable,
      savingsPercent: comparable ? ((tools!.efficiencyUsage ?? tools!.usage).totalTokens! - (code!.efficiencyUsage ?? code!.usage).totalTokens!) / (tools!.efficiencyUsage ?? tools!.usage).totalTokens! * 100 : null,
      tools, code };
  });
  const grouped = new Map<string, typeof pairs>();
  for (const pair of pairs) {
    const key = `${pair.surface}/${pair.scenario}/${pair.cachePair}`;
    grouped.set(key, [...grouped.get(key) ?? [], pair]);
  }
  const groups = [...grouped.values()].map(group => {
    const first = group[0]!, comparable = group.filter(pair => pair.comparable);
    const arms = group.flatMap(pair => [pair.tools, pair.code]).filter((row): row is BenchmarkRow => !!row);
    return { surface: first.surface, scenario: first.scenario, cachePair: first.cachePair, pairs: group.length, comparablePairs: comparable.length,
      failureRate: arms.filter(row => !verifiedAnswer(row)).length / arms.length,
      incompleteUsage: arms.filter(row => !measuredUsage(row)).length,
      failedAttempts: arms.reduce((total, row) => total + (row.stability?.failedAttempts ?? 0), 0),
      excludedTransportAttempts: arms.reduce((total, row) => total + (row.stability?.excludedTransportAttempts ?? 0), 0),
      unknownUsageAttempts: arms.reduce((total, row) => total + (row.stability?.unknownUsageAttempts ?? 0), 0),
      totalTokenSavingsPercent: stats(comparable.map(pair => pair.savingsPercent!)),
      toolsTokens: stats(comparable.map(pair => (pair.tools!.efficiencyUsage ?? pair.tools!.usage).totalTokens!)), codeTokens: stats(comparable.map(pair => (pair.code!.efficiencyUsage ?? pair.code!.usage).totalTokens!)),
      toolsElapsedMs: stats(group.flatMap(pair => pair.tools ? [pair.tools.elapsedMs] : [])), codeElapsedMs: stats(group.flatMap(pair => pair.code ? [pair.code.elapsedMs] : [])),
      automatedConfirmationMs: stats(arms.map(row => row.confirmationMs ?? 0)) };
  });
  const surfaceResults = benchmarkSurfaces.map(surface => {
    const arms = rows.filter(row => row.surface === surface);
    const pairedBenchmarkComplete = arms.length === 50 && benchmarkScenarios.every(scenario =>
      Array.from({ length: 5 }, (_, group) => pairs.find(pair => pair.surface === surface && pair.scenario === scenario && pair.group === group))
        .every(pair => pair?.matched && pair.tools && pair.code && verifiedAnswer(pair.tools) && verifiedAnswer(pair.code) && measuredUsage(pair.tools) && measuredUsage(pair.code)));
    const savingsMeasurementComplete = pairedBenchmarkComplete && benchmarkScenarios.every(scenario => {
      const cohort = groups.filter(group => group.surface === surface && group.scenario === scenario);
      return cohort.reduce((total, group) => total + group.comparablePairs, 0) === 5;
    });
    return { surface, attemptedArms: arms.length, requiredArms: 50, correctArms: arms.filter(verifiedAnswer).length,
      comparablePairs: pairs.filter(pair => pair.surface === surface && pair.comparable).length, pairedBenchmarkComplete, savingsMeasurementComplete };
  });
  const pairedBenchmarkComplete = rows.length === 100 && surfaceResults.every(result => result.pairedBenchmarkComplete);
  const savingsMeasurementComplete = pairedBenchmarkComplete && surfaceResults.every(result => result.savingsMeasurementComplete);
  return { pairedBenchmarkComplete, savingsMeasurementComplete, savingsThresholdPercent: null, surfaceResults, measurementPolicy: "收益只报告各入口同缓存类配对的实际流程Token差额与比例，不设最低节省门槛；明确网络失败单列，模型纠错计入，简单查询单列", pairs: pairs.map(({ tools, code, ...pair }) => ({ ...pair, toolsTokens: (tools?.efficiencyUsage ?? tools?.usage)?.totalTokens ?? null, codeTokens: (code?.efficiencyUsage ?? code?.usage)?.totalTokens ?? null })), groups };
}

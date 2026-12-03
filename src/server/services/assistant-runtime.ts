import type { ProviderCall, ProviderMessage } from "./assistant-provider.ts";
import { CODE_LIMITS, CodeModeError } from "../application/code-mode/limits.ts";
import { encodeCodeJson } from "../application/code-mode/json.ts";
import { safeCodeError } from "../application/code-mode/context.ts";
import { ASSISTANT_OUTPUT_FORMAT } from "./assistant-prompts.ts";
import { assistantPlanningTimeoutCorrection, assistantResponseCorrection, assistantResponseFormatError, assistantResponseFailureCorrection, normalizeAssistantResponse } from "./assistant-response.ts";
import type { CodeFact } from "../../shared/code-mode.ts";
/** Model-only references never change the stored/public execution envelope. */
function codeFactEnvelopes(messages: ProviderMessage[]) {
  const calls = new Set<string>();
  const retained = new Map<string, unknown[]>();
  const envelopes: { index: number; message: ProviderMessage; value: Record<string, unknown>; facts: unknown[] }[] = [];
  for (const [index, message] of messages.entries()) {
    for (const raw of message.tool_calls ?? []) {
      const call = raw as { id?: string; function?: { name?: string } };
      if (call.id && ["code_execute", "code.execute"].includes(call.function?.name ?? "")) calls.add(call.id);
    }
    if (message.role !== "tool" || !message.tool_call_id || !calls.has(message.tool_call_id) || !message.content) continue;
    try {
      const value = JSON.parse(message.content);
      if (value?.version !== 1 || !value.execution || !Array.isArray(value.facts)) continue;
      let facts = value.facts;
      if (value.factsPrefix !== undefined) {
        const prefix = value.factsPrefix;
        const previous = typeof prefix?.toolCallId === "string" ? retained.get(prefix.toolCallId) : undefined;
        if (!previous || prefix.count !== previous.length) continue;
        facts = [...previous, ...facts];
      }
      retained.set(message.tool_call_id, facts);
      envelopes.push({ index, message, value, facts });
    } catch { /* Unrecognized content never justifies omitting host facts. */ }
  }
  return envelopes;
}
function codeExecutionFactMessages(messages: ProviderMessage[]) {
  const projected = [...messages];
  let previous: { id: string; facts: string[] } | undefined;
  for (const envelope of codeFactEnvelopes(messages)) {
    const encoded = envelope.facts.map(fact => encodeCodeJson(fact));
    if (previous?.facts.length && previous.facts.length <= encoded.length && previous.facts.every((fact, index) => fact === encoded[index])) {
      projected[envelope.index] = { ...envelope.message, content: JSON.stringify({ ...envelope.value,
        facts: envelope.facts.slice(previous.facts.length), factsPrefix: { toolCallId: previous.id, count: previous.facts.length },
      }) };
    }
    if (!previous || encoded.length >= previous.facts.length) previous = { id: envelope.message.tool_call_id!, facts: encoded };
  }
  return projected;
}
/** The assistant's execution envelopes contain cumulative host facts. Reference
 * an exact retained prefix rather than injecting it again in execution state.
 * New, changed or failed observations remain explicit; business replies stay intact. */
export function codeStateFactReferences(messages: ProviderMessage[], facts: CodeFact[]) {
  let retained = 0, toolCallId: string | undefined;
  const encoded = facts.map(fact => encodeCodeJson(fact));
  for (const envelope of codeFactEnvelopes(messages)) {
    try {
      if (envelope.facts.length <= retained || envelope.facts.length > facts.length) continue;
      if (!envelope.facts.every((fact, index) => encodeCodeJson(fact) === encoded[index])) continue;
      retained = envelope.facts.length;
      toolCallId = envelope.message.tool_call_id;
    } catch { /* An unrecognized reply cannot justify omitting any host fact. */ }
  }
  return { facts: facts.slice(retained), ...(toolCallId ? { factsRetainedInToolResult: toolCallId } : {}) };
}
/** Byte bound for the complete model request, with space held for final-answer instructions/output. */
export function assertCodeModelContext(messages: ProviderMessage[], tools: unknown[], reserveFinal = true) {
  try {
    return Buffer.byteLength(encodeCodeJson({ messages, tools }, { bytes: CODE_LIMITS.intermediateBytes - (reserveFinal ? CODE_LIMITS.envelopeBytes : 0) }));
  } catch { throw new CodeModeError("CONTEXT_LIMIT_EXCEEDED"); }
}
const isCodeDiscoveryContext = (message: ProviderMessage) => message.role === "system" && message.content?.startsWith('{"type":"assistant_code_discovery"');
/** Repeat discovery keeps one complete copy of an identical contract. Business
 * results and different contract versions remain in chronological order. */
export function codePlanningMessages(messages: ProviderMessage[]): ProviderMessage[] {
  const searchIds = new Set<string>();
  for (const message of messages) for (const raw of message.tool_calls ?? []) {
    const call = raw as { id?: string; function?: { name?: string } };
    if (call.id && ["code_search", "code.search"].includes(call.function?.name ?? "")) searchIds.add(call.id);
  }
  const latest = new Map<string, { toolCallId?: string; context?: string }>();
  const projected = [...messages];
  for (let index = messages.length - 1; index >= 0; index--) {
    const message = messages[index]!;
    if ((!isCodeDiscoveryContext(message) && (message.role !== "tool" || !searchIds.has(message.tool_call_id ?? ""))) || !message.content) continue;
    let value: Record<string, unknown>;
    try { value = JSON.parse(message.content); } catch { continue; }
    if (!value || !Array.isArray(value.contracts)) continue;
    let changed = false;
    const contracts = value.contracts.map((contract: Record<string, unknown>) => {
      if (!contract.inputSchema || !contract.outputSchema) return contract;
      const key = JSON.stringify([contract.name, contract.version, contract.inputSchema, contract.outputSchema]);
      const retained = latest.get(key);
      if (!retained) { latest.set(key, message.role === "tool" ? { toolCallId: message.tool_call_id! } : { context: "assistant_code_discovery" }); return contract; }
      const { inputSchema: _input, outputSchema: _output, ...identity } = contract;
      changed = true;
      return { ...identity, ...(retained.toolCallId ? { schemaRetainedInToolResult: retained.toolCallId } : { schemaRetainedInContext: retained.context }) };
    });
    if (changed) projected[index] = { ...message, content: JSON.stringify({ ...value, contracts }) };
  }
  return codeExecutionFactMessages(projected);
}
/** Discovery schemas are planning context. The answer retains contract identity
 * and every business result/fact, without repeating schemas it cannot invoke. */
export function codeAnswerMessages(messages: ProviderMessage[]): ProviderMessage[] {
  const searchIds = new Set<string>();
  for (const message of messages) for (const raw of message.tool_calls ?? []) {
    const call = raw as { id?: string; function?: { name?: string } };
    if (call.id && ["code_search", "code.search"].includes(call.function?.name ?? "")) searchIds.add(call.id);
  }
  return messages.map(message => {
    if ((!isCodeDiscoveryContext(message) && (message.role !== "tool" || !searchIds.has(message.tool_call_id ?? ""))) || !message.content) return message;
    let value: Record<string, unknown>;
    try { value = JSON.parse(message.content); } catch { return message; }
    if (!value || !Array.isArray(value.contracts)) return message;
    const contracts = value.contracts.map((contract: Record<string, unknown>) => {
      const { inputSchema: _input, outputSchema: _output, ...identity } = contract;
      return identity;
    });
    return { ...message, content: JSON.stringify({ ...value, contracts, schemasOmittedForAnswer: true }) };
  });
}
/** Tool count, rounds, response sizes and wall time are independently bounded. */
export async function runAssistantLoop(options: {
  mode?: "tools" | "code";
  request?: string;
  messages: ProviderMessage[];
  tools: unknown[] | (() => unknown[]);
  turn: (
    messages: ProviderMessage[],
    tools: unknown[],
  ) => Promise<{ content: string; calls: ProviderCall[] }>;
  invoke: (name: string, args: Record<string, unknown>) => Promise<unknown>;
  toolName?: (name: string) => string;
  retryIncompleteResponse?: (content: string) => string | undefined;
  pendingConfirmation?: () => boolean;
  resumePlanning?: () => boolean;
  planningSignal?: AbortSignal;
  check: () => Promise<void>;
  status: (
    phase: "thinking" | "tool" | "answering",
    toolName?: string,
  ) => Promise<void>;
}) {
  const { messages } = options;
  let count = 0;
  let corrected = false;
  let completionCorrected = false;
  let limitRecovered = false;
  let planningTimeoutRecovered = false;
  let exhausted = false;
  let terminalAnswer: string | undefined;
  const pendingToolText = (result: { content: string; calls?: unknown[] }) => !!result.calls?.length || /<(?:tool_call|function=|parameter=)/iu.test(result.content);
  // A prepared proposal pauses the business request until the client confirms it.
  const deliveryRequest = () => options.pendingConfirmation?.() ? undefined : options.request;
  const invalidFinal = (result: { content: string; calls?: unknown[] }) => !result.content.trim() || pendingToolText(result) || assistantResponseFormatError(result.content, deliveryRequest());
  for (let round = 0; round < 6; round++) {
    if (options.planningSignal?.aborted) break;
    await options.check();
    await options.status("thinking");
    const tools = typeof options.tools === "function" ? options.tools() : options.tools;
    if (options.mode === "code") messages.splice(0, messages.length, ...codePlanningMessages(messages));
    if (tools.length > 128) throw Error("模型工具超过128项");
    // Answer projection is request-local: a bounded correction may still need
    // the retained planning contracts in the original conversation.
    const modelMessages = options.mode === "code" && !tools.length ? codeAnswerMessages(messages) : messages;
    if (options.mode === "code") assertCodeModelContext(modelMessages, tools);
    let result: Awaited<ReturnType<typeof options.turn>>;
    try { result = await options.turn(modelMessages, tools); }
    catch (error) {
      if (tools.length && !planningTimeoutRecovered && round < 5 && !options.planningSignal?.aborted) {
        const recovery = assistantPlanningTimeoutCorrection(error);
        if (recovery) {
          await options.check();
          planningTimeoutRecovered = true;
          messages.push({ role: "system", content: recovery });
          continue;
        }
      }
      const resumePlanning = round < 5 && !options.planningSignal?.aborted && (!!tools.length || options.resumePlanning?.() === true);
      const correction = assistantResponseFailureCorrection(error, { corrected: limitRecovered, canContinue: !options.planningSignal?.aborted, phase: resumePlanning ? "planning" : "answering" });
      if (!correction) throw error;
      limitRecovered = true;
      messages.push({ role: "system", content: correction });
      if (resumePlanning) continue;
      break;
    }
    if (options.mode === "code" && !tools.length && result.calls.length) {
      // Unoffered calls are not executed or added to the evidence ledger.
      messages.push({ role: "system", content: "当前交付请求没有提供任何工具，上一回复的工具调用未执行。若还需读取，恢复原规划后按已有精确契约补查；不得把未执行调用当作业务事实。" });
      if (!corrected && round < 5 && !options.planningSignal?.aborted && options.resumePlanning?.()) {
        corrected = true;
        continue;
      }
      break;
    }
    if (!result.calls.length) result = { ...result, content: normalizeAssistantResponse(result.content, deliveryRequest()) };
    const planningExpired = options.planningSignal?.aborted;
    if (planningExpired && result.calls.length) break;
    if (!result.calls.length) {
      // Missing business steps and malformed delivery are independent failures.
      // Each gets one correction inside the same planning deadline and six rounds.
      const correction = !planningExpired && !completionCorrected && round < 5 && options.retryIncompleteResponse?.(result.content);
      if (correction) {
        if (!tools.length && options.resumePlanning && !options.resumePlanning()) break;
        completionCorrected = true;
        messages.push({ role: "assistant", content: result.content }, { role: "user", content: correction });
        continue;
      }
      const emptyCorrection = assistantResponseCorrection(result.content, { request: deliveryRequest(), corrected, canContinue: !planningExpired && (!!tools.length || !!options.resumePlanning) && round < 5 });
      if (emptyCorrection) {
        if (!tools.length && options.resumePlanning && !options.resumePlanning()) break;
        corrected = true;
        messages.push({ role: "system", content: emptyCorrection });
        continue;
      }
      if (!invalidFinal(result) && !/^(完成|done)[。.!！]?$/iu.test(result.content.trim())) terminalAnswer = result.content;
      break;
    }
    if (count + result.calls.length > 32 || result.calls.length > 16) {
      if (count + result.calls.length <= 32 && !corrected && round < 5) {
        corrected = true;
        messages.push({ role: "system", content: `上一批工具调用超过单轮16次上限，整批尚未执行，也没有对应业务证据。请拆成每轮最多16次，仅调用完成原请求必需的工具；本轮总调用预算还剩${32 - count}次。保留既有证据，不能把未执行的调用当作已完成；仍须输出用户要求的业务正文。` });
        continue;
      }
      messages.push({
        role: "system",
        content:
          "工具调用批次超出单轮或本轮总预算，超额批次尚未执行。保留已取得的证据直接回答；对未完成的查询明确说明不足，绝不能猜测。",
      });
      break;
    }
    const invocation: ProviderMessage = {
      role: "assistant",
      content: null,
      tool_calls: result.calls.map((c) => ({
        id: c.id,
        type: "function",
        function: { name: c.name, arguments: c.arguments },
      })),
    };
    if (options.mode === "code") {
      try { assertCodeModelContext([...messages, invocation], tools); }
      catch {
        messages.push({ role: "user", content: "完整上下文预算不足，本轮工具尚未执行。基于已有事实回答并说明不足。" });
        break;
      }
    }
    messages.push(invocation);
    for (const call of result.calls) {
      await options.check();
      count++;
      await options.status(
        "tool",
        options.toolName?.(call.name) ?? call.name.replaceAll("_", "."),
      );
      if (options.mode !== "code" && call.arguments.length > 12000) throw Error("工具参数超出限制");
      let value: unknown;
      try {
        if (options.mode === "code") {
          if (exhausted) throw new CodeModeError("CONTEXT_LIMIT_EXCEEDED");
          if (Buffer.byteLength(call.arguments) > CODE_LIMITS.argumentBytes) throw new CodeModeError("PARAMETER_LIMIT_EXCEEDED");
        }
        // Some compatible providers omit arguments for a no-argument call.
        // The tool's own schema still validates all required parameters.
        const args = JSON.parse(call.arguments.trim() || "{}");
        if (!args || Array.isArray(args) || typeof args !== "object")
          throw Error("参数必须为对象");
        value = await options.invoke(
          call.name,
          args as Record<string, unknown>,
        );
      } catch (error) {
        value = options.mode === "code" ? { error: safeCodeError(error, "assistant") } : {
          error: "工具不可用、参数不合法或权限不足；不能据此猜测业务事实。",
        };
      }
      let content: string;
      if (options.mode === "code") {
        try {
          content = encodeCodeJson(value, { bytes: CODE_LIMITS.searchBytes });
          assertCodeModelContext([...messages, { role: "tool", tool_call_id: call.id, content }], tools);
        } catch (error) {
          exhausted = true;
          content = encodeCodeJson({ error: safeCodeError(error, "assistant"), incomplete: true });
        }
      } else content = JSON.stringify(value);
      messages.push({
        role: "tool",
        tool_call_id: call.id,
        content:
          options.mode !== "code" && content.length > 40000
            ? JSON.stringify({
                truncated: true,
                note: "结果超出限制，请缩小查询或分页",
                preview: content.slice(0, 35000),
              })
            : content,
      });
    }
    if (exhausted || options.pendingConfirmation?.()) break;
  }
  await options.check();
  await options.status("answering");
  // A confirmation card is host control output, not another model-generation task.
  // All business fields remain in the already prepared immutable card/plan.
  if (options.pendingConfirmation?.()) return "操作建议已准备，尚未执行业务修改。请核对操作卡并确认；确认后继续处理依赖步骤并核验结果。";
  if (terminalAnswer !== undefined) {
    if (options.mode === "code" && Buffer.byteLength(terminalAnswer) > CODE_LIMITS.resultBytes) throw new CodeModeError("OUTPUT_LIMIT_EXCEEDED");
    return terminalAnswer;
  }
  messages.push({
    role: "system",
    content:
      ASSISTANT_OUTPUT_FORMAT + "现在依据已获取的实时证据给出最终答案。不可再调用工具；注明数据时间及中文业务来源；仅在问题涉及延期/落后时说明相关基准。计划日期采用服务端dateFacts，今天到期不等于逾期或已完成。计划完成/归档与日期按逐节点lifecycleFacts.statement分别陈述，混合状态不得合并为均已完成/已闭环，也不得跨节点转移状态；节点逾期不得泛化为全项目落后，未经关联覆盖与预期进度基准核验则整体是否落后未知。用中文业务名/key，不回显内部执行字段、UUID或函数别名；已有操作卡则简短引导确认，不重复整卡。不要输出内部规划。",
  });
  const answerMessages = options.mode === "code" ? codeAnswerMessages(messages) : messages;
  if (options.mode === "code") assertCodeModelContext(answerMessages, [], false);
  let final: Awaited<ReturnType<typeof options.turn>>;
  try { final = await options.turn(answerMessages, []); }
  catch (error) {
    const correction = assistantResponseFailureCorrection(error, { corrected: limitRecovered, phase: "answering" });
    if (!correction) throw error;
    answerMessages.push({ role: "system", content: correction });
    final = { content: "", calls: [] };
  }
  if (!final.calls.length) final = { ...final, content: normalizeAssistantResponse(final.content, deliveryRequest()) };
  if (invalidFinal(final)) {
    // Text emitted in the provider's tool syntax is not an executed operation
    // or user-facing answer. Keep it out of history and permit one metered
    // correction with no tools, preserving existing business evidence.
    answerMessages.push({ role: "system", content: ASSISTANT_OUTPUT_FORMAT + "上一回复没有可交付的业务正文（为空、仅有未执行的工具调用格式或未遵循原请求明确要求的JSON格式），不能作为最终答案。最终阶段没有任何工具可调用。现在仅根据已有服务端证据输出非空正文；缺失事实明确未知，不输出内部推理、tool_call、函数参数或脚本，不声称进行了新的执行。" });
    if (options.mode === "code") assertCodeModelContext(answerMessages, [], false);
    await options.check();
    final = await options.turn(answerMessages, []);
    if (!final.calls.length) final = { ...final, content: normalizeAssistantResponse(final.content, deliveryRequest()) };
    if (invalidFinal(final)) throw new CodeModeError("INVALID_MODEL_OUTPUT");
  }
  const answer = final.content;
  if (options.mode === "code" && Buffer.byteLength(answer) > CODE_LIMITS.resultBytes) throw new CodeModeError("OUTPUT_LIMIT_EXCEEDED");
  return answer;
}

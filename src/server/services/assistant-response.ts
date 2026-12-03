import { ASSISTANT_OUTPUT_FORMAT } from "./assistant-prompts.ts";

/** Only resume a timed-out model turn. Tool operations have separate recovery rules. */
export function assistantPlanningTimeoutCorrection(error: unknown) {
  if (!(error instanceof Error)) return undefined;
  const reason = error.cause instanceof Error ? error.cause : error;
  if (reason.name !== "TimeoutError") return undefined;
  return "上一轮模型请求超时，本轮没有采用其中的内容或工具调用。依据上下文中已有的服务端回执继续原请求，仅补齐尚未完成的步骤。已执行的操作不得重复执行，已登记的建议不得重复登记。";
}

/** Recover only a metered, empty completion. The host retains the current phase,
 * tool receipts and budgets; partial calls/text and unknown costs stay terminal. */
export function assistantResponseFailureCorrection(error: unknown, options: { corrected?: boolean; canContinue?: boolean; phase?: "planning" | "answering" } = {}) {
  if (options.corrected || options.canContinue === false) return undefined;
  const cause = (error as { cause?: { code?: string; emptyFinal?: boolean; usageKnown?: boolean } } | null)?.cause;
  if (cause?.code !== "TOKEN_LIMIT" || cause.emptyFinal !== true || cause.usageKnown !== true) return undefined;
  if (options.phase === "planning") return ASSISTANT_OUTPUT_FORMAT + "上一请求输出额度已满，未返回任何可执行工具调用或正文，该失败仍保留计量。当前仍在工具阶段：保留已有服务端回执，只完成原请求必需的下一步读取或登记待确认建议。使用最小参数或短脚本直接调用已提供的工具，避免重新展开全流程分析。已执行或待确认的操作不可重复；确认只由用户完成。已有足够实时证据才直接输出原要求的业务正文，不得把未执行的任务说成完成。";
  return ASSISTANT_OUTPUT_FORMAT + "上一请求仅有内部推理且输出额度已满，没有可交付的业务正文，该失败仍保留计量。现在只依据已有服务端证据，按原请求的格式与字段名给出简短可见正文；未知必须明确，不猜测、不重复写入，不声称进行了新操作。不可再调用工具，不再规划脚本、确认流程或额外查询。";
}

/** Only explicit JSON delivery instructions are checked, never business values.
 * The request comes from the user, not from tool replies or hidden test answers. */
export function assistantResponseFormatError(content: string, request = "") {
  const { lastLine, jsonOnly } = assistantJsonFormat(request);
  if (!lastLine && !jsonOnly) return false;
  const text = content.trim();
  try { JSON.parse(lastLine ? text.split(/\r?\n/u).at(-1)! : text); return false; }
  catch { return true; }
}
function assistantJsonFormat(request: string) {
  const lastLine = /(?:最后一行|末行)[^。！？\n]{0,40}(?:输出|返回|给出)[^。！？\n]{0,20}\bJSON\b|\blast[ -]line\b[^.!?\n]{0,40}\bJSON\b|\bJSON\b[^.!?\n]{0,40}\blast[ -]line\b/iu.test(request);
  const jsonOnly = /(?:仅|只)(?:需要)?(?:输出|返回)[^。！？\n]{0,20}\bJSON\b|\b(?:return|output|respond\s+with)\s+(?:only\s+JSON|JSON\s+only)\b/iu.test(request);
  return { lastLine, jsonOnly };
}
/** Change layout only after validating a complete terminal JSON value.
 * Whitespace is removed lexically so large numeric literals and duplicate keys remain exact. */
export function normalizeAssistantResponse(content: string, request = "") {
  const { lastLine, jsonOnly } = assistantJsonFormat(request);
  if ((!lastLine && !jsonOnly) || !assistantResponseFormatError(content, request)) return content;
  const text = content.trimEnd();
  let prefix = "", value: string | undefined;
  const fence = /(?:^|\r?\n)[ \t]*```(?:json)?[ \t]*\r?\n([\s\S]*?)\r?\n[ \t]*```[ \t]*$/iu.exec(text);
  if (fence) { prefix = text.slice(0, fence.index).trimEnd(); value = fence[1]; }
  else if (lastLine) {
    const lines = text.split(/\r?\n/u);
    for (let index = lines.length - 1; index >= 0; index--) {
      if (!/^[ \t]*[[{]/u.test(lines[index]!)) continue;
      const candidate = lines.slice(index).join("\n");
      try { JSON.parse(candidate); prefix = lines.slice(0, index).join("\n").trimEnd(); value = candidate; break; } catch { /* Try the enclosing complete JSON. */ }
    }
  }
  if (value === undefined || jsonOnly && !lastLine && prefix) return content;
  try { JSON.parse(value); } catch { return content; }
  let compact = "", quoted = false, escaped = false;
  for (const character of value) {
    if (quoted) {
      compact += character;
      if (escaped) escaped = false;
      else if (character === "\\") escaped = true;
      else if (character === '"') quoted = false;
    } else if (character === '"') { quoted = true; compact += character; }
    else if (!/[ \t\r\n]/u.test(character)) compact += character;
  }
  return prefix ? prefix + "\n" + compact : compact;
}
/** Shared bounded feedback only: never synthesize an answer from tool results. */
export function assistantResponseCorrection(content: string, options: { request?: string; corrected?: boolean; canContinue?: boolean } = {}) {
  if (options.corrected || options.canContinue === false) return undefined;
  if (!content.trim()) return ASSISTANT_OUTPUT_FORMAT + "上一轮没有返回最终业务正文或工具调用。脚本结果不等于已经向用户答复，不能把内部推理或空回复当作最终答案。请在原有轮次和调用预算内，按原请求的格式输出可见正文；依据已核验的业务结果回答，缺少事实则明确未知，不输出占位文字。";
  if (assistantResponseFormatError(content, options.request)) return ASSISTANT_OUTPUT_FORMAT + "上一回复未遵循原请求明确要求的JSON格式。请在原有轮次和调用预算内，按原请求的格式与字段名重新输出；只依据已有实时事实，未知仍须如实表达，不能为了满足格式猜数值、重复写入或声称执行了新操作。";
  return undefined;
}

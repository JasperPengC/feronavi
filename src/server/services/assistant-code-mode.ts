import { assistantCodeRequestId } from "../application/code-mode/identity.ts";
import { codeExecuteSchema, codeSearchSchema, CODE_SOURCE_DESCRIPTION, CODE_INPUT_DESCRIPTION, type CodeReply } from "../../shared/code-mode.ts";
import { DomainError } from "../../shared/errors.ts";
import { codeMode } from "../application/code-mode/service.ts";
import { CodeExecutionContext, withCodeContext } from "../application/code-mode/context.ts";
import type { CodeAccess } from "../application/code-mode/types.ts";
import { CODE_GUEST_API_GUIDE } from "../application/code-mode/guide.ts";
import { CodeModeError } from "../application/code-mode/limits.ts";
import { safeCodeError } from "../application/code-mode/context.ts";
import { searchCodeTools } from "../application/code-mode/catalogue.ts";
import { z } from "zod";

const executeSchema = codeExecuteSchema.omit({ requestId: true }).extend({ answerReady: z.boolean().optional() });
/** The model never supplies control IDs or confirmation; the host binds every script to its message. */
export class AssistantCodeTools {
  readonly context = new CodeExecutionContext();
  readonly executions: NonNullable<import("../../shared/rag.ts").RagChatResult["codeExecutions"]> = [];
  private sequence = 0;
  private completed = false;
  private answerReady = false;
  private answerPhase = false;
  private contracts = new Set<string>();
  private access: CodeAccess;
  private options: { persistent: boolean; namespace: string; signal?: AbortSignal; requestQuery?: string; readHints?: string[] };
  constructor(access: CodeAccess, options: { persistent: boolean; namespace: string; signal?: AbortSignal; requestQuery?: string; readHints?: string[] }) { this.access = access; this.options = options; }
  get hasCompletedExecution() { return this.completed; }
  resumePlanning() { this.answerReady = false; this.answerPhase = false; }
  definitions() {
    this.answerPhase = this.answerReady;
    if (this.answerPhase) return [];
    return [
      { type: "function", function: { name: "code_search", description: "宿主已按本轮原始问题预取契约（assistant_code_discovery）；优先直接使用其中contracts，无需重复搜索或重写问题猜名称。缺少的候选用完整name传入names补查，其他需求用query搜索；省略query按原问题搜索。names含未知名会拒绝整次请求。", parameters: { type: "object", properties: { query: { type: "string", maxLength: 500 }, names: { type: "array", items: { type: "string" }, maxItems: 3 } }, additionalProperties: false } } },
      { type: "function", function: { name: "code_execute", description: CODE_GUEST_API_GUIDE + "未取得精确契约的能力会返回CONTRACT_REQUIRED，先补查code_search.names。确认只能由用户完成。", parameters: { type: "object", properties: { code: { type: "string", description: CODE_SOURCE_DESCRIPTION }, input: { description: CODE_INPUT_DESCRIPTION }, answerReady: { type: "boolean", description: "本轮所需读取均完成且无需补查或准备计划时设true，请求下一轮无工具交付正文；不表示业务成功或用户确认。省略或false继续规划。" }, responseBytes: { type: "integer", minimum: 1024, maximum: 98304 } }, required: ["code"], additionalProperties: false } } },
    ];
  }
  async initialDiscovery() {
    const names: string[] = [];
    for (const name of [...new Set(this.options.readHints ?? [])]) {
      const tool = this.access.tools.find(tool => tool.name === name && tool.kind === "read");
      if (tool && await this.access.canDiscover(tool)) names.push(name);
      if (names.length === 3) break;
    }
    if (names.length) {
      const query = this.options.requestQuery?.replace(/[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}/giu, " ").slice(0, 500);
      const found = query?.trim() ? await searchCodeTools({ ...this.access,
        canDiscover: async tool => (this.options.persistent || tool.kind === "read") && await this.access.canDiscover(tool),
      }, { query }) : undefined;
      const current = found?.contracts.map(tool => tool.name) ?? [];
      // Keep the current request's best contract. Related continuation reads
      // fill its remaining slots; an unrelated new domain follows its query.
      const related = names.filter(name => !current.length || current.some(tool => tool.split(".")[0] === name.split(".")[0]));
      if (related.length) return await this.invoke("code_search", { names: [...new Set([...current.slice(0, 1), ...related, ...current.slice(1)])].slice(0, 3) }) as Awaited<ReturnType<typeof codeMode.search>>;
    }
    if (!this.options.requestQuery?.trim()) return null;
    return await this.invoke("code_search", {}) as Awaited<ReturnType<typeof codeMode.search>>;
  }
  async invoke(name: string, args: Record<string, unknown>) {
    if (this.answerPhase) throw new DomainError("FORBIDDEN", "交付阶段未提供工具，需先恢复规划", null);
    // A later offered call in the same batch supersedes an earlier delivery
    // request. Closing tools takes effect only at the next model request.
    this.answerReady = false;
    const available: CodeAccess = { ...this.access,
      canDiscover: async tool => (this.options.persistent || tool.kind === "read") && await this.access.canDiscover(tool),
    };
    if (name === "code_search") {
      const parsed = codeSearchSchema.safeParse(args);
      if (!parsed.success) throw new CodeModeError("VALIDATION", "VALIDATION", "search");
      const search = parsed.data;
      if (!search.query?.trim() && !search.names?.length && this.options.requestQuery) {
        // A missing model query defaults to the actual user request; identity
        // and project scope remain supplied by the trusted access adapter.
        search.query = this.options.requestQuery.replace(/[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}/giu, " ").slice(0, 500);
      }
      const result = await codeMode.search(available, search);
      for (const tool of result.contracts ?? []) this.contracts.add(tool.name);
      return result;
    }
    if (name !== "code_execute") throw new DomainError("FORBIDDEN", "模型只能搜索或准备，确认必须由用户完成", null);
    const { answerReady, ...parsed } = executeSchema.parse(args);
    const requestId = assistantCodeRequestId(this.options.namespace, ++this.sequence);
    const assertContract = (name: string) => { if (!this.contracts.has(name)) throw new CodeModeError("CONTRACT_REQUIRED"); };
    const access: CodeAccess = { ...available,
      inputSchema: tool => { assertContract(tool.name); return this.access.inputSchema?.(tool) ?? tool.inputSchema; },
      read: async (name, parameters) => { assertContract(name); return this.access.read(name, parameters); },
    };
    let reply: CodeReply;
    const execution = this.context.fork();
    try { reply = await codeMode.execute(access, { ...parsed, requestId }, execution, this.options.signal); }
    catch (error) {
      if (!(error instanceof CodeModeError) || this.options.signal?.aborted) throw error;
      // Failure facts retain their resource policy. Their live access reads
      // share this turn's original budget, just like successful execution.
      try { reply = await withCodeContext(execution, () => codeMode.readRequest(access, requestId, false)); }
      catch { throw error; }
      if (!reply?.execution || reply.plan) throw error;
      this.executions.push({ requestId, executionId: reply.execution.executionId, plan: null });
      return { ...reply, error: safeCodeError(error, "execute") };
    }
    this.completed ||= reply.execution.status === "completed";
    this.answerReady = answerReady === true && reply.execution.status === "completed" && !reply.execution.incomplete && !reply.plan && !this.options.signal?.aborted;
    this.executions.push({ requestId, executionId: reply.execution.executionId, plan: reply.plan });
    return reply;
  }
}

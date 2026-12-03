import { AsyncLocalStorage } from "node:async_hooks";
import type { CodeFact, CodeJson, CodeSafeError } from "../../../shared/code-mode.ts";
import { DomainError } from "../../../shared/errors.ts";
import { CodeBudget } from "./budget.ts";
import { encodeCodeJson, hashCodeJson } from "./json.ts";
import { CODE_LIMITS, CodeModeError, safeCodeJsonIssue } from "./limits.ts";
import { CodeParameterError } from "./parameter-error.ts";
import type { CodeRecordPolicy } from "./types.ts";
import { collectAssistantResources } from "../../services/assistant-projection.ts";

function readPagination(parameters: Record<string, unknown>, value: Record<string, unknown>) {
  const rows = [value.items, value.rows, value.members, value.messages].find((item): item is unknown[] => Array.isArray(item));
  const hasTotal = typeof value.total === "number" && Number.isFinite(value.total) && !!rows;
  if (!hasTotal && !Object.hasOwn(value, "nextCursor") && typeof value.hasMore !== "boolean" && typeof value.errorHasMore !== "boolean") return null;
  const pagination: Record<string, CodeJson> = rows ? { returned: rows.length } : {};
  if (hasTotal) {
    pagination.total = value.total as number;
    pagination.page = typeof parameters.page === "number" ? parameters.page : 1;
    pagination.pageSize = typeof parameters.pageSize === "number" ? parameters.pageSize : null;
  }
  for (const key of ["page", "pageSize", "limit", "offset", "before", "cursor", "nextCursor", "hasMore", "errorOffset", "errorLimit", "errorCount", "errorHasMore"]) {
    const item = Object.hasOwn(value, key) ? value[key] : parameters[key];
    if (item === null || typeof item === "string" || typeof item === "boolean" || typeof item === "number" && Number.isFinite(item)) pagination[key] = item;
  }
  if (Array.isArray(value.errorReport)) pagination.errorReturned = value.errorReport.length;
  // 末页没有后继游标，也不能代表从第一页开始的完整集合。
  const afterStart = [pagination.offset, pagination.errorOffset].some(item => typeof item === "number" && item > 0)
    || typeof pagination.page === "number" && pagination.page > 1
    || parameters.before != null || parameters.cursor != null;
  const complete = (!hasTotal || rows!.length >= (value.total as number)) && !afterStart
    && value.hasMore !== true && value.errorHasMore !== true && value.nextCursor == null;
  return { complete, pagination };
}

export function safeCodeError(error: unknown, phase?: string): CodeSafeError {
  const code = error instanceof CodeModeError || error instanceof DomainError ? error.code : "INTERNAL";
  const parameterIssue = error instanceof CodeParameterError ? error.parameterIssue : undefined;
  if (parameterIssue) phase = "parameters";
  if (error instanceof CodeModeError && ["parameters", "result", "search"].includes(error.phase ?? "")) phase = error.phase;
  const message = code === "CONTRACT_REQUIRED" ? "尚未取得该能力的精确参数和结果契约；请将候选完整name传入code_search.names，读取Schema后重写脚本，不要猜测字段"
    : code === "VALIDATION" && phase === "search" ? "搜索参数不合法：先只用query按业务词搜索，不要猜测names；从返回候选选择完整名称，names每次最多3个。精确查询时省略responseBytes。"
    : code === "VALIDATION" ? "业务调用未通过校验；先看本次facts中失败工具的error。parameterIssue仅表示参数结构错误：fields是当前契约允许字段，required是必填字段，complete=false时按toolName补查精确契约。显式映射workItemId、caseId等字段，不能用通用id替代；修正参数后再执行，不能原样重试失败脚本。没有parameterIssue时按业务规则处理，不得绕过校验。"
    : code === "FORBIDDEN" && phase === "search" ? "精确名称不存在或当前不可发现；不要继续猜测名称。去掉names，只用query按业务词搜索，再从返回候选取得精确契约；不能据此推断业务数据或绕过权限。"
    : code === "SANDBOX_MISSING_RETURN" ? 'code顶层没有返回值；只定义async function或async()=>不会执行。移除外层函数包装，直接写await和return。写操作例：await api.propose("workitem.create",{projectId:input.projectId,type:"TASK",title:input.title});return {prepared:true};'
    : code === "SANDBOX_SYNTAX_ERROR" ? "脚本语法错误；使用JavaScript函数体，不要包含Markdown围栏、TypeScript类型或模块导入"
    : code === "SANDBOX_SCHEMA_FIELD_ERROR" ? "脚本读取了outputSchema未声明的业务字段；schemaIssue.locations为当前契约中出错对象的路径及允许字段（*表示数组/字典条目），据此修正完整路径；complete=false时按toolName补查完整契约。不能把未知字段用可选链、空数组、0或false兜底为业务事实。声明的可选字段和开放字典仍允许缺值；已执行读取以宿主facts为准"
    : code === "SANDBOX_TYPE_ERROR" ? "脚本字段或值类型错误；先检查本次code.execute是否同时传了input：省略时input为null，不会从用户问题或上次执行自动填充。脚本读取input字段时，在与code同级的input参数补传原始值，不要只修改脚本。再按精确outputSchema检查对象与数组，api.call不额外包裹result；已执行的读取以宿主facts为准"
    : code === "SANDBOX_REFERENCE_ERROR" ? "脚本引用了不存在的变量；显式输入只通过input读取，不提供宿主或模块环境"
    : code === "OUTPUT_LIMIT_EXCEEDED" && phase === "search" ? "完整搜索契约超出请求额度；省略responseBytes并用names精确补查，必要时每次只查一个能力。不能截断Schema或猜测字段。"
    : code === "INVALID_JSON" && phase === "parameters" ? "业务调用参数不是合法JSON；检查参数字段是否为undefined或无效值，项目和对象ID从显式input读取；按精确inputSchema传独立对象参数"
    : code === "INVALID_JSON" && phase === "result" ? "脚本返回值不是合法JSON；必须在当前函数体顶层显式return并await所需读取，不要只定义或返回函数，不返回undefined、NaN或Promise；缺失事实不能填0"
    : code === "INVALID_JSON" ? "脚本输入、调用参数或返回值不是合法JSON；必须在函数体顶层显式return，不能返回undefined、NaN、Promise或函数，字段缺失不能填0冒充事实"
    : "执行未能完成，请根据错误码和执行记录处理";
  const jsonIssue = error instanceof CodeModeError && code === "INVALID_JSON" ? safeCodeJsonIssue(error.jsonIssue) : undefined;
  const schemaIssue = error instanceof CodeModeError && code === "SANDBOX_SCHEMA_FIELD_ERROR" ? error.schemaIssue : undefined;
  return { code, message: message + (jsonIssue ? "；jsonIssue.path为从0开始的对象属性顺序或数组索引，reason指出具体非法类型。只修正结果投影，不重复已确认写入；保留事实，不用0/false填补缺失。" : ""), ...(phase ? { phase } : {}), ...(jsonIssue ? { jsonIssue } : {}), ...(schemaIssue ? { schemaIssue } : {}), ...(parameterIssue ? { parameterIssue } : {}) };
}

/** Shared by all scripts in one assistant turn; host work outlives sandbox cancellation. */
export class CodeExecutionContext {
  readonly budget: CodeBudget;
  readonly facts: CodeFact[] = [];
  readonly reads: CodeRecordPolicy["reads"] = [];
  private active = 0;
  private drains: (() => void)[] = [];
  private lostFacts = false;
  private actorPolicy: string | undefined;
  private readonly parent?: CodeExecutionContext;
  constructor(budget = new CodeBudget(), parent?: CodeExecutionContext) { this.budget = budget; this.parent = parent; }
  /** A disclosure owns its facts; its parent retains turn-wide accounting and policy. */
  fork() { return new CodeExecutionContext(this.budget, this); }
  get incomplete() { return this.lostFacts || this.facts.some(fact => !fact.complete); }
  markIncomplete() { this.lostFacts = true; this.parent?.markIncomplete(); }
  get pending() { return this.active; }
  bindActorPolicy(hash: string) {
    this.parent?.bindActorPolicy(hash);
    if (this.actorPolicy !== undefined && this.actorPolicy !== hash) throw new CodeModeError("POLICY_CHANGED");
    this.actorPolicy = hash;
  }
  begin() {
    const endParent = this.parent?.begin();
    this.active++;
    let ended = false;
    return () => {
      if (ended) return;
      ended = true;
      if (--this.active === 0) this.drains.splice(0).forEach(resolve => resolve());
      endParent?.();
    };
  }
  async drain() { if (this.active) await new Promise<void>(resolve => this.drains.push(resolve)); }
  captureRead(toolName: string, parameters: Record<string, unknown>, value: unknown) {
    const guard = { toolName, parameters: JSON.parse(encodeCodeJson(parameters)), resources: collectAssistantResources(toolName, value, null) };
    const key = hashCodeJson({ toolName, parameters });
    const prior = this.reads.find(read => hashCodeJson({ toolName: read.toolName, parameters: read.parameters }) === key);
    if (prior) {
      const resources = [...prior.resources, ...guard.resources.filter(resource => !prior.resources.some(old => old.kind === resource.kind && old.id === resource.id))];
      const merged = { ...prior, resources };
      encodeCodeJson(this.reads.map(read => read === prior ? merged : read), { bytes: CODE_LIMITS.planBytes });
      prior.resources = resources;
    } else {
      encodeCodeJson([...this.reads, guard], { bytes: CODE_LIMITS.planBytes });
      this.reads.push(guard);
    }
    this.parent?.captureRead(toolName, parameters, value);
  }
  record(toolName: string, args: unknown, value: unknown, error?: unknown, phase: CodeFact["phase"] = "read") {
    const fact: CodeFact = { toolName, phase, observedAt: new Date().toISOString(), parametersHash: hashCodeJson(args), complete: !error };
    if (error) fact.error = safeCodeError(error, phase);
    else {
      const root = value && typeof value === "object" ? value as Record<string, unknown> : {};
      const page = readPagination(args as Record<string, unknown>, root);
      if (page) { fact.complete = page.complete; fact.pagination = page.pagination; }
      fact.bytes = Buffer.byteLength(encodeCodeJson(value, { bytes: CODE_LIMITS.toolResultBytes }));
    }
    this.appendFact(fact);
  }
  private appendFact(fact: CodeFact) {
    try {
      encodeCodeJson([...this.facts, fact], { bytes: CODE_LIMITS.factBytes });
      this.facts.push(fact);
    } catch { this.lostFacts = true; }
    this.parent?.appendFact(fact);
  }
}
const storage = new AsyncLocalStorage<CodeExecutionContext>();
export const currentCodeContext = () => storage.getStore();
export const withCodeContext = <T>(context: CodeExecutionContext, fn: () => Promise<T>) => storage.run(context, fn);

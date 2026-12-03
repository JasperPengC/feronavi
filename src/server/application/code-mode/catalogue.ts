import type { CodeSearchInput } from "../../../shared/code-mode.ts";
import type { ToolDef } from "../capabilities/tools.ts";
import { describeTool } from "../capabilities/contracts.ts";
import { CODE_LIMITS, CodeModeError } from "./limits.ts";
import { encodeCodeJson, hashCodeJson } from "./json.ts";
import { codeReadOutputSchema } from "./read-output.ts";
import { codeSchemaAtPath } from "./references.ts";
import { CODE_CONTROL_GUIDE } from "./guide.ts";

export interface CodeCatalogueAccess {
  tools: readonly ToolDef[];
  canDiscover(tool: ToolDef): Promise<boolean>;
  inputSchema?(tool: ToolDef): Record<string, unknown>;
  outputSchema?(tool: ToolDef): Record<string, unknown>;
}
/** Business vocabulary enriches discovery metadata, never capability implementations or permissions. */
const businessPhrases: Record<string, readonly string[]> = {
  workitem: ["工作项", "任务", "父子任务", "work item", "task", "subtask", "parent child"],
  requirementChange: ["需求 影响", "需求变更", "影响指纹", "requirement change", "impact"],
  testCase: ["测试覆盖", "需求覆盖", "测试用例", "用例版本", "用例 引用", "test case", "coverage"],
  testSuite: ["测试套件", "用例分组"],
  testPlan: ["测试计划", "执行报告", "测试失败", "测试结果"],
  testRun: ["测试执行", "执行详情", "执行失败", "测试失败", "关联缺陷", "执行 失败", "执行 缺陷", "test run", "test execution", "execution"],
  delivery: ["交付证据", "发布门禁", "交付来源"],
};
const vocabulary: Record<string, readonly string[]> = {
  impact: ["影响"], affected: ["影响"], coverage: ["覆盖", "需求版本引用"],
  reference: ["引用"], version: ["版本", "version", "revision"],
  create: ["创建", "新建"], update: ["修改", "更新"], delete: ["删除"],
  list: ["列表", "列出", "查询"], get: ["读取"], report: ["报告"],
  failed: ["失败"], failure: ["失败"], defects: ["缺陷"],
};
const segmenter = new Intl.Segmenter("zh", { granularity: "word" });
const words = (value: string) => value.replace(/([a-z])([A-Z])/gu, "$1 $2").toLowerCase().split(/[\s._-]+/u).filter(Boolean)
  .flatMap(word => /[\p{Script=Han}]/u.test(word) ? [...segmenter.segment(word)].filter(part => part.isWordLike).map(part => part.segment) : [word]);
const writeIntent = (query: string) => /\b(create|add|update|delete|remove|assign|transition|start|complete|submit|propose|write)\b|创建|新建|添加|修改|更新|删除|指派|流转|提交|准备|写入/iu.test(query);
export function codeToolExclusion(tool: ToolDef): string | null {
  if (["meta.capabilities", "meta.tool"].includes(tool.name)) return "完整目录发现统一使用code.search";
  if (/^(code|rag|agent|systemBackup|systemRestore)\./u.test(tool.name)) return "执行、确认与系统维护使用原专用入口";
  if (/^(integration|webhook|im)\./u.test(tool.name)) return "集成与凭据管理不在本批范围";
  if (["collab.command", "collab.update", "collab.publishPage"].includes(tool.name)) return "协作编辑使用原协作与确认入口";
  return null;
}
export function proposalSchema(tool: ToolDef) {
  const schema = structuredClone(tool.inputSchema);
  const visit = (value: Record<string, unknown>) => {
    if (value.properties && typeof value.properties === "object") {
      const properties = value.properties as Record<string, unknown>;
      delete properties.userConfirmed; delete properties.idempotencyKey;
    }
    if (Array.isArray(value.required)) value.required = value.required.filter(key => !["userConfirmed", "idempotencyKey"].includes(String(key)));
    for (const key of ["allOf", "anyOf", "oneOf"]) if (Array.isArray(value[key])) for (const branch of value[key] as Record<string, unknown>[]) visit(branch);
  };
  visit(schema);
  return schema;
}
export async function searchCodeTools(access: CodeCatalogueAccess, input: CodeSearchInput) {
  if ((input.query !== undefined && (typeof input.query !== "string" || input.query.length > 500))
    || (input.names !== undefined && (!Array.isArray(input.names) || input.names.length > CODE_LIMITS.searchContracts || input.names.some(name => typeof name !== "string" || !name.length || name.length > 128)))
    || (input.limit !== undefined && (!Number.isSafeInteger(input.limit) || input.limit < 1 || input.limit > CODE_LIMITS.searchCandidates))
    || (input.responseBytes !== undefined && (!Number.isSafeInteger(input.responseBytes) || input.responseBytes < 1))) throw new CodeModeError("VALIDATION");
  const allowed: ToolDef[] = [];
  for (const tool of access.tools) if (!codeToolExclusion(tool) && await access.canDiscover(tool)) allowed.push(tool);
  const originalQuery = (input.query ?? "").trim();
  const controlQuery = /\b(?:code[._\s]+commit|codeCommit)\b|\bcommit\b.*(?:计划|确认|写操作|写入|write|plan|confirm)/iu.test(originalQuery);
  const businessQuery = allowed.some(tool => originalQuery.toLowerCase().includes(tool.name.toLowerCase()))
    || Object.values(businessPhrases).some(phrases => phrases.some(phrase => originalQuery.toLowerCase().includes(phrase)));
  if (controlQuery && !businessQuery && !input.names?.length) {
    const reply = { version: 1, candidates: [], contracts: [], domains: [], schemaHint: CODE_CONTROL_GUIDE };
    encodeCodeJson(reply, { bytes: Math.min(input.responseBytes ?? CODE_LIMITS.searchBytes, CODE_LIMITS.searchBytes) });
    return reply;
  }
  // Dotted output-field paths describe data, not a capability or an operation.
  // Preserve actual names; otherwise revision.requirements would promote
  // historical revision tools over the current entity's read contract.
  const fieldPaths: string[][] = [];
  const rawQuery = (input.query ?? "").trim().replace(/[A-Za-z_$][\w$]*(?:\.[A-Za-z_$][\w$]*)+/gu, path => {
    if (allowed.some(tool => tool.name.toLowerCase() === path.toLowerCase())) return path;
    fieldPaths.push(path.split(".")); return " ";
  });
  const query = rawQuery.replace(/([a-z])([A-Z])/gu, "$1 $2").toLowerCase();
  const terms = [...new Set(words(rawQuery))];
  const identifiers = rawQuery.toLowerCase().split(/[\s,;，；]+/u);
  const ranked = !query || input.names?.length ? [] : allowed.map(tool => {
    const name = new Set(words(tool.name)), description = tool.description.toLowerCase();
    const phrases = businessPhrases[tool.name.split(".")[0]!] ?? [];
    const domainMatch = phrases.some(phrase => query.includes(phrase) || /\s/u.test(phrase) && words(phrase).every(term => terms.includes(term)));
    const namedMatch = words(tool.name.split(".")[0]!).every(term => terms.includes(term));
    const exactName = identifiers.includes(tool.name.toLowerCase());
    // A requested operation is an identifier, not every subword of a longer
    // method. "testCase get revision requirements" requests get; revision
    // also names a returned field and must not silently select getRevision.
    const exactOperation = (domainMatch || namedMatch) && identifiers.includes(tool.name.slice(tool.name.indexOf(".") + 1).toLowerCase());
    const schema = fieldPaths.length && tool.kind === "read" ? access.outputSchema?.(tool) ?? codeReadOutputSchema(tool) : undefined;
    const fieldMatch = schema && fieldPaths.some(path => {
      try { codeSchemaAtPath(schema, path); return true; }
      catch { return false; }
    });
    const score = terms.reduce((score, term) => score + (name.has(term) ? 3 : 0)
      + (description.includes(term) ? 1 : 0)
      + (vocabulary[term]?.some(alias => description.includes(alias)) ? 2 : 0), 0)
      // Explicit write verbs outrank incidental words in longer descriptions.
      // Match aliases on the capability name so 创建 also finds 新建 metadata.
      + (tool.kind === "write" && [...name].some(term => /^(create|add|update|delete|remove|assign|transition|start|complete|submit|propose|write)$/u.test(term) && (terms.includes(term) || vocabulary[term]?.some(alias => query.includes(alias)))) ? 12 : 0)
      + (domainMatch ? 8 : 0)
      + (exactName ? 24 : 0)
      + (exactOperation ? 12 : 0)
      + (fieldMatch ? 12 : 0)
      + ([...name].some(term => term !== "get" && vocabulary[term]?.some(alias => query.includes(alias))) ? 6 : 0);
    return { tool, score, exactDomain: domainMatch || namedMatch || fieldMatch };
  }).filter(row => row.score > 0).sort((a, b) => b.score - a.score || a.tool.name.localeCompare(b.tool.name))
    .slice(0, input.limit ?? CODE_LIMITS.searchCandidates);
  const candidates = ranked
    .map(({ tool }) => ({ name: tool.name, description: tool.description, kind: tool.kind, domain: tool.name.split(".")[0]! }));
  const contractFor = (name: string) => {
    const tool = allowed.find(tool => tool.name === name);
    if (!tool) throw new CodeModeError("FORBIDDEN", "工具不存在或当前入口不允许", "search");
    const inputSchema = access.inputSchema?.(tool) ?? proposalSchema(tool);
    const outputSchema = access.outputSchema?.(tool) ?? describeTool(tool).outputSchema!;
    const version = hashCodeJson({ inputSchema, outputSchema });
    return { name, description: tool.description, kind: tool.kind, inputSchema, outputSchema, version };
  };
  const contracts = (input.names ?? []).map(contractFor);
  const domainCounts = new Map<string, number>();
  if (!query && !contracts.length) for (const tool of allowed) {
    const domain = tool.name.split(".")[0]!; domainCounts.set(domain, (domainCounts.get(domain) ?? 0) + 1);
  }
  const reply = { version: 1, candidates, contracts,
    domains: [...domainCounts.entries()].sort(([a], [b]) => a.localeCompare(b)).slice(0, 10).map(([name, count]) => ({ name, count })),
    ...(!query && !contracts.length ? { schemaHint: "空查询只有部分领域导航，不表示没有能力。下一步将原业务问题放入query；再从候选选择完整names补查契约。通常省略limit和responseBytes，重复空查询不会取得业务契约。" } : {}),
    ...(controlQuery ? { schemaHint: CODE_CONTROL_GUIDE } : {}),
  };
  const compact = (included = contracts) => ({ ...reply, contracts: included,
    candidates: candidates.map(candidate => {
      if (!included.some(contract => contract.name === candidate.name)) return candidate;
      const { description: _description, ...identity } = candidate;
      return identity;
    }),
  });
  const bytes = Math.min(input.responseBytes ?? CODE_LIMITS.searchBytes, CODE_LIMITS.searchBytes);
  try { encodeCodeJson(reply, { bytes }); }
  catch (error) {
    if (error instanceof CodeModeError && error.code === "OUTPUT_LIMIT_EXCEEDED") throw new CodeModeError(error.code, error.code, "search");
    throw error;
  }
  let omittedForBudget = false;
  if (!input.names?.length && candidates.length) {
    // Include useful exact contracts within the existing response bound.
    // A domain's best match supplies the contract; alternatives remain named
    // candidates for exact lookup, without injecting several large schemas.
    const domains = new Set<string>();
    const matchedDomain = ranked.some(row => row.exactDomain);
    const relevant = candidates.filter(candidate => (candidate.kind === "read" || writeIntent(query))
      && (!matchedDomain || ranked.find(row => row.tool.name === candidate.name)?.exactDomain));
    const diverse = relevant.filter(candidate => {
      if (domains.has(candidate.domain)) return false;
      domains.add(candidate.domain); return true;
    });
    for (const candidate of diverse) {
      if (contracts.length >= CODE_LIMITS.searchContracts) break;
      const contract = contractFor(candidate.name);
      try { encodeCodeJson(compact([...contracts, contract]), { bytes }); }
      catch (error) {
        if (error instanceof CodeModeError && error.code === "OUTPUT_LIMIT_EXCEEDED") { omittedForBudget = true; continue; }
        throw error;
      }
      contracts.push(contract);
    }
  }
  if (omittedForBudget) {
    const hinted = { ...compact(), schemaHint: "部分完整契约未能放入当前responseBytes额度；候选不能代替契约。用names精确补查缺少的能力，并省略responseBytes，不能猜字段或截断Schema。" };
    try { encodeCodeJson(hinted, { bytes }); return hinted; }
    catch (error) { if (!(error instanceof CodeModeError && error.code === "OUTPUT_LIMIT_EXCEEDED")) throw error; }
  }
  return compact();
}

/** 模型只装载当前业务工具；文件和凭据以服务端受控引用传递。 */
import type { ToolDef } from "../application/capabilities/tools.ts";
import { BUSINESS_WORKFLOWS } from "../application/capabilities/business-workflows.ts";
import { assistantModelToolName } from "./assistant-execution.ts";
import { DomainError } from "../../shared/errors.ts";
type InputSchema = Record<string, unknown> & {
  properties?: Record<string, unknown>;
  required?: string[];
};
export function assistantInputSchema(tool: ToolDef): InputSchema {
  const schema = structuredClone(tool.inputSchema) as InputSchema;
  const properties = schema.properties ?? {};
  // 确认只属于服务器保存的操作卡；模型既看不到该字段，也不能自行声明确认。
  delete properties.userConfirmed;
  schema.properties = properties;
  schema.required = (schema.required ?? []).filter((key) => key !== "userConfirmed");
  for (const combinator of ["anyOf", "oneOf", "allOf"]) {
    if (Array.isArray(schema[combinator])) schema[combinator] = (schema[combinator] as InputSchema[]).map((branch) => ({ ...branch, ...(branch.required ? { required: branch.required.filter((key) => key !== "userConfirmed") } : {}) }));
  }
  // 有必填资源标识时，执行边界从真实归属解析projectId，避免旧读回链重复要求模型猜测。
  const resourceIds = ["workItemId", "pageId", "ideaId", "milestoneId", "iterationId", "releaseId", "moduleId", "commentId", "attachmentId", "ruleId", "formId", "submissionId", "fieldId", "dashboardId", "widgetId", "workflowId", "stateId", "transitionId", "batchId", "savedViewId", "policyId", "targetId"];
  if (schema.required.some((key) => resourceIds.includes(key)) || tool.name.startsWith("attachment.")) schema.required = schema.required.filter((key) => key !== "projectId");
  if (tool.name === "attachment.download") {
    schema.required = schema.required.filter((key) => !["targetId", "targetType"].includes(key));
    delete schema.oneOf;
  }
  if (tool.name === "page.restore") schema.required = schema.required.filter((key) => key !== "expectedRevisionId");
  const binary = ["attachment.upload", "import.create"].includes(tool.name);
  const credential = ["integration.create", "integration.update"].includes(tool.name);
  if (!binary && !credential) return schema;
  const originals = binary ? ["contentBase64", "dataBase64"] : ["token"];
  const replacement = binary ? "artifactId" : "credentialRef";
  const required = schema.required;
  for (const original of originals) delete properties[original];
  properties[replacement] = {
    type: "string", format: "uuid",
    description: binary ? "用户已上传的受控文件引用，不可自行编造" : "用户通过专用表单提交并绑定目标服务的凭据引用；不可从对话索取密钥",
  };
  schema.required = [...required.filter((key) => !originals.includes(key)), ...(binary || originals.some((key) => required.includes(key)) ? [replacement] : [])];
  return schema;
}
const discovery = (
  name: string,
  description: string,
  properties: Record<string, unknown> = {},
  required: string[] = [],
) => ({
  type: "function",
  function: {
    name,
    description,
    parameters: {
      type: "object",
      properties,
      required,
      additionalProperties: false,
    },
  },
});
export class AssistantModelTools {
  private active: ToolDef[];
  private registry: ToolDef[];
  private base: Set<string>;
  private persistent: boolean;
  private requestTools = new Set<string>();
  constructor(registry: ToolDef[], base: Set<string>, persistent: boolean) {
    this.registry = registry;
    this.base = base;
    this.persistent = persistent;
    this.active = this.registry.filter(
      (t) => this.base.has(t.name) && (persistent || t.kind === "read"),
    );
  }
  definitions() {
    const definitions = [
      discovery(
        "assistant_workflows",
        "发现业务流程；提供query可按业务名、工具名或描述查找精确工具，再按workflow或names装载契约。",
        { query: { type: "string", maxLength: 100 } },
      ),
      discovery(
        "assistant_loadWorkflow",
        "仅在缺少能力时装载。按workflow装载流程，或按names装载最多16个精确工具；names接受目录中的name或modelName，二者任选其一。返回loaded即已可直接调用其中modelName，不要再次装载。切换保留原请求预取能力、证据及建议，不累积其它临时工具。",
        {
          workflow: {
            type: "string",
            enum: BUSINESS_WORKFLOWS.map((f) => f.id),
          },
          names: { type: "array", items: { type: "string" }, minItems: 1, maxItems: 16, uniqueItems: true },
        },
      ),
      ...this.active.map((t) => ({
        type: "function",
        function: {
          name: assistantModelToolName(t),
          description:
            t.kind === "write"
              ? `登记待确认建议，不执行写入。成功登记后才有操作卡。${t.description}`
              : t.description,
          parameters: assistantInputSchema(t),
        },
      })),
    ];
    if (definitions.length > 128)
      throw new DomainError("INTERNAL", "模型工具预算超限", null);
    return definitions;
  }
  has(name: string) {
    return this.active.some((t) => assistantModelToolName(t) === name);
  }
  /** Use the same bounded business ranking as Code Mode before spending a model
   * turn on discovery. This only exposes contracts; execution still authorizes. */
  async prepare(question: string) {
    const { searchCodeTools } = await import("../application/code-mode/catalogue.ts");
    const { codeReadOutputSchema } = await import("../application/code-mode/read-output.ts");
    const found = await searchCodeTools({ tools: this.registry, canDiscover: async tool => this.persistent || tool.kind === "read", inputSchema: assistantInputSchema, outputSchema: codeReadOutputSchema }, {
      query: question.replace(/[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}/giu, " ").slice(0, 500),
    });
    const names = found.contracts.map(tool => tool.name);
    this.requestTools = new Set(names);
    if (names.length) this.load(undefined, names);
  }
  /** Model feedback is bounded by the current registry, never inferred aliases. */
  loadForModel(workflow?: string, requestedNames?: string[]) {
    try { return this.load(workflow, requestedNames); }
    catch (error) {
      if (!(error instanceof DomainError) || error.code !== "VALIDATION") throw error;
      return { error: { code: error.code, message: "整次装载被拒绝，当前工具集未改变。仅使用loaded中的精确modelName；它们已经可以调用。缺少其它能力时用assistant_workflows.query发现，再精确装载name或modelName，不要猜测前后缀或混入未知名称。" },
        changed: false, loaded: this.active.map(tool => ({ name: tool.name, modelName: assistantModelToolName(tool), kind: tool.kind })) };
    }
  }
  discover(query?: string) {
    const names = new Set(
      this.registry
        .filter((t) => this.persistent || t.kind === "read")
        .map((t) => t.name),
    );
    return {
      workflows: BUSINESS_WORKFLOWS.map((f) => ({
        id: f.id, purpose: f.purpose,
        missingTools: f.steps.filter((n) => !names.has(n)),
      })),
      ...(query?.trim() ? (() => {
        const words = query.trim().toLowerCase().split(/\s+/u);
        const matches = this.registry.filter(t => names.has(t.name) && words.some(word => `${t.name} ${t.description}`.toLowerCase().includes(word)));
        return { tools: matches.slice(0, 16).map(t => ({ name: t.name, modelName: assistantModelToolName(t), kind: t.kind, description: t.description })), total: matches.length, truncated: matches.length > 16 };
      })() : {}),
      confirmationRequired: true,
    };
  }
  load(workflow?: string, requestedNames?: string[]) {
    const flow = workflow ? BUSINESS_WORKFLOWS.find((f) => f.id === workflow) : undefined;
    if (workflow ? !flow || requestedNames !== undefined : !requestedNames?.length || requestedNames.length > 16)
      throw new DomainError("VALIDATION", "请选择有效流程或最多16个精确工具", null);
    const eligible = this.registry.filter(
      (t) => this.persistent || t.kind === "read",
    );
    const resolved = requestedNames?.map(name => {
      const matches = eligible.filter(tool => tool.name === name || assistantModelToolName(tool) === name);
      if (matches.length !== 1) throw new DomainError("VALIDATION", "名称不存在、不唯一或当前会话不支持；从目录的name或modelName精确选择，不要猜测名称", null);
      return matches[0]!.name;
    });
    const names = new Set<string>(flow?.steps ?? resolved);
    const active = eligible.filter(
      (t) => this.base.has(t.name) || this.requestTools.has(t.name) || names.has(t.name),
    );
    if (active.length + 2 > 128)
      throw new DomainError("INTERNAL", "业务工具预算超限", null);
    const changed = active.length !== this.active.length || active.some((tool, index) => this.active[index] !== tool);
    this.active = active;
    return {
      workflow,
      changed,
      loaded: this.active
        .map((t) => ({
          name: t.name,
          modelName: assistantModelToolName(t),
          kind: t.kind,
        })),
      nextStep: "这些modelName已可直接调用；使用其当前tools参数契约执行必要读取或登记待确认建议。不要为同一工具重复发现或装载；本次装载本身未读取或修改业务数据。",
      confirmationRequired: true,
    };
  }
}

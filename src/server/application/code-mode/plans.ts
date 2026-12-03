import { randomUUID } from "node:crypto";
import { AjvJsonSchemaValidator } from "@modelcontextprotocol/sdk/validation/ajv";
import type { CodeJson, CodePreparedStep } from "../../../shared/code-mode.ts";
import type { RagActionProposal } from "../../../shared/rag.ts";
import type { ToolDef } from "../capabilities/tools.ts";
import { assistantInputSchema } from "../../services/assistant-model-tools.ts";
import { proposeAssistantAction, authorizeAssistantTool } from "../../services/assistant-tools.ts";
import { assistantActionTarget } from "../../services/assistant-resource.ts";
import { executePreparedCapability } from "../capability-execution.ts";
import { codeToolExclusion, proposalSchema } from "./catalogue.ts";
import { encodeCodeJson, hashCodeJson } from "./json.ts";
import { codeSchemaAtPath, validateCodeReferences, resolveCodeRefs, substituteCodeReferences } from "./references.ts";
import { CodeModeError } from "./limits.ts";
import { currentCodeContext } from "./context.ts";
import type { CodeAccess, CodeStepExecutor } from "./types.ts";
import { codeCommitCallBound, type CodeCommitReadBaseline } from "./commit-budget.ts";

const validator = new AjvJsonSchemaValidator();
const entityTools = new Set(["workitem.create", "workitem.update", "workitem.assign", "workitem.transition", "workitem.comment", "comment.update", "page.create", "page.update", "plan.createMilestone", "plan.updateMilestone", "plan.createIteration", "plan.updateIteration", "plan.createRelease", "plan.updateRelease", "plan.createModule", "plan.updateModule"]);
export function codeStepOutputSchema(tool: ToolDef): Record<string, unknown> {
  if (!entityTools.has(tool.name)) return { type: "object", description: "经过回读验证的业务事实；未声明字段不能用于延迟引用" };
  return { type: "object", properties: { id: { type: "string", format: "uuid" },
    ...(tool.name.startsWith("workitem.") && tool.name !== "workitem.comment" ? { version: { type: "integer" } } : {}) }, required: ["id"], additionalProperties: true };
}
export function codePolicyVersion(tool: ToolDef) {
  return hashCodeJson({ strategy: "fixed-capability-v1", budgetPolicy: "staged-read-bounds-v3", input: proposalSchema(tool), output: codeStepOutputSchema(tool) });
}
function toolFor(access: CodeAccess, name: string) {
  const tool = access.tools.find(tool => tool.name === name && tool.kind === "write");
  if (!tool || codeToolExclusion(tool)) throw new CodeModeError("FORBIDDEN");
  return tool;
}
function preparation(step: CodePreparedStep) { return step.preparation as unknown as { action: RagActionProposal; readBaseline: CodeCommitReadBaseline[]; deferredVersion: boolean; deferredTarget: boolean }; }

export const codeStepExecutor: CodeStepExecutor = {
  async prepare(access, name, parameters, previous) {
    await access.check();
    const tool = toolFor(access, name);
    if (!await access.canDiscover(tool)) throw new CodeModeError("FORBIDDEN");
    if (Object.hasOwn(parameters, "userConfirmed") || Object.hasOwn(parameters, "idempotencyKey")) throw new CodeModeError("VALIDATION");
    const schemas = new Map(previous.map(step => [step.stepId, { outputSchema: codeStepOutputSchema(toolFor(access, step.toolName)) }]));
    const refs = validateCodeReferences(parameters, schemas);
    const schema = access.inputSchema?.(tool) ?? assistantInputSchema(tool);
    const samples = new Map(refs.map(ref => {
      const target = codeSchemaAtPath(schema, ref.parameterPath);
      const source = ref.outputSchema;
      const sourceType = String(source.type), targetTypes = Array.isArray(target.type) ? target.type : [target.type];
      if (!targetTypes.includes(sourceType) && !(sourceType === "integer" && targetTypes.includes("number"))) throw new CodeModeError("INVALID_REFERENCE", "引用字段类型与目标参数不一致");
      const sample = sourceType === "string" ? (target.format === "uuid" ? "00000000-0000-4000-8000-000000000001" : "reference") : 1;
      return [hashCodeJson({ $codeRef: { stepId: ref.stepId, path: ref.outputPath } }), sample];
    }));
    const checked = validator.getValidator<Record<string, unknown>>(schema as typeof tool.inputSchema)(substituteCodeReferences(parameters, ref => samples.get(hashCodeJson(ref))));
    if (!checked.valid) throw new CodeModeError("VALIDATION");
    const literals = substituteCodeReferences(parameters, () => undefined) as Record<string, unknown>;
    if (refs.length && typeof parameters.projectId !== "string") throw new CodeModeError("INVALID_REFERENCE", "依赖步骤须固定项目范围");
    const target = assistantActionTarget(name, literals);
    const versionRef = refs.find(ref => ["version", "expectedVersion"].includes(ref.parameterPath[0]!));
    if (versionRef && target) {
      const source = previous.find(step => step.stepId === versionRef.stepId)!;
      if (preparation(source).action.targetId !== target.id) throw new CodeModeError("INVALID_REFERENCE", "版本引用必须来自同一目标对象的前序步骤");
    }
    const before = currentCodeContext()?.budget.used ?? 0;
    let readBaseline: CodeCommitReadBaseline[] = [];
    const direct = { ...parameters };
    if (!Object.hasOwn(tool.inputSchema.properties ?? {}, "projectId")) delete direct.projectId;
    const action = await proposeAssistantAction(access.assistant, tool, refs.length ? literals : direct,
      refs.length ? { validatedTemplate: true, deferredKeys: refs.map(ref => ref.parameterPath[0]!) } : undefined,
      reads => { readBaseline = reads.map(read => ({ toolName: read.toolName, parameters: read.parameters,
        value: Object.fromEntries(["total", "pageSize", "targetType", "targetId", "projectId", "memberId"].flatMap(key => {
          const value = read.value && typeof read.value === "object" ? (read.value as Record<string, unknown>)[key] : undefined;
          return typeof value === "string" || typeof value === "number" ? [[key, value]] : [];
        })) })); });
    const deferredTarget = !!refs.find(ref => ["workItemId", "pageId", "milestoneId", "iterationId", "releaseId", "moduleId", "commentId"].includes(ref.parameterPath[0]!));
    if (versionRef) {
      action.observations = action.observations?.filter(observation => !Object.values(observation.parameters).includes(target?.id));
      delete action.target;
    }
    action.parameters = parameters;
    const cost = Math.max(0, (currentCodeContext()?.budget.used ?? before) - before);
    return { stepId: randomUUID(), toolName: name, parameters: JSON.parse(encodeCodeJson(parameters)),
      policyVersion: codePolicyVersion(tool), title: action.presentation?.title ?? tool.name,
      preparation: JSON.parse(encodeCodeJson({ action, readBaseline, cost, deferredVersion: !!versionRef, deferredTarget }, { domain: true })) };
  },
  commitCost(step) {
    const data = preparation(step);
    return codeCommitCallBound(data.action, data.readBaseline, data.deferredTarget || data.deferredVersion);
  },
  async execute(access, step, outputs) {
    const tool = toolFor(access, step.toolName);
    if (step.policyVersion !== codePolicyVersion(tool)) throw new CodeModeError("POLICY_CHANGED");
    const data = preparation(step), action = structuredClone(data.action);
    action.id = step.stepId;
    action.parameters = resolveCodeRefs(step.parameters, outputs) as Record<string, unknown>;
    if (data.deferredTarget || data.deferredVersion) {
      const current = await authorizeAssistantTool(access.assistant, tool, action.parameters);
      const target = assistantActionTarget(tool.name, action.parameters);
      if (target) {
        action.targetId = target.id;
        delete action.target;
        action.expectedVersion = typeof action.parameters.expectedVersion === "number" ? action.parameters.expectedVersion
          : typeof action.parameters.version === "number" ? action.parameters.version : null;
      }
      action.resources = [...(action.resources ?? []), ...current.resources];
    }
    const result = await executePreparedCapability(access.assistant, tool, action);
    const receipt = JSON.parse(encodeCodeJson(result.value, { domain: true }));
    const approvalPending = receipt.outcome === "approval_pending";
    const output = receipt.value as CodeJson;
    if (!approvalPending && !validator.getValidator(codeStepOutputSchema(tool))(output).valid) throw new CodeModeError("VERIFICATION_FAILED");
    return { output, receipt, approvalPending };
  },
};

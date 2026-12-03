import type { RagActionProposal, RagResourceRef, RagResourceKind } from "../../shared/rag.ts";
import type { CodePlanState } from "../../shared/code-mode.ts";

/** Conversation control state is separate from prose and from fresh business evidence. */
export interface AssistantContinuation {
  actions: {
    toolName: string;
    status: string;
    projectId: string | null;
    parameters: Record<string, string | number | null>;
    result?: { observedAt?: string; outcome?: "approval_pending"; resources: RagResourceRef[]; identity: Record<string, string | number | null> };
  }[];
  truncated: boolean;
}
export const assistantResourceReadName = (kind: RagResourceKind) => kind === "workItem" ? "workitem.get" : kind === "page" ? "page.get"
  : kind === "idea" ? "idea.get" : kind === "comment" ? "comment.list" : `plan.get${kind[0]!.toUpperCase()}${kind.slice(1)}`;
/** Hints expose current contracts, never old schemas or current business facts. */
export function assistantContinuationReadHints(state?: AssistantContinuation) {
  const names = new Set<string>();
  for (const action of [...state?.actions ?? []].reverse()) {
    if (!["confirmed", "succeeded"].includes(action.status) || !action.result || action.result.outcome === "approval_pending") continue;
    for (const resource of action.result.resources) {
      names.add(assistantResourceReadName(resource.kind));
      if (resource.kind === "workItem" && (typeof action.result.identity.parentId === "string" || typeof action.parameters.parentId === "string")) names.add("workitem.children");
      if (names.size >= 3) return [...names].slice(0, 3);
    }
  }
  return [...names];
}
function identity(value: unknown) {
  const row = value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : {};
  return Object.fromEntries(["id", "key", "title", "type", "projectId", "parentId", "workItemId", "pageId", "milestoneId", "iterationId", "releaseId", "moduleId"].flatMap(key => {
    const item = row[key];
    return typeof item === "string" && item.length <= 240 || typeof item === "number" || item === null ? [[key, item]] : [];
  })) as Record<string, string | number | null>;
}
export function appendAssistantContinuation(state: AssistantContinuation, actions: RagActionProposal[], plan?: CodePlanState) {
  const append = (toolName: string, status: string, projectId: string | null, parameters: unknown, result?: RagActionProposal["result"]) => {
    if (state.actions.length >= 60) { state.truncated = true; return; }
    if (result && result.resources.length > 10) state.truncated = true;
    state.actions.push({ toolName, status, projectId, parameters: identity(parameters), ...(result ? { result: {
      observedAt: result.observedAt, ...(result.outcome ? { outcome: result.outcome } : {}), resources: result.resources.slice(0, 10).map(({ kind, id }) => ({ kind, id })), identity: identity(result.value),
    } } : {}) });
  };
  for (const action of actions) append(action.toolName, action.status, action.projectId, action.parameters, action.result);
  for (const step of plan?.steps ?? []) {
    const definition = plan?.document?.steps.find(candidate => candidate.stepId === step.stepId);
    if (!definition) continue;
    const parameters = identity(definition.parameters);
    // Only the host-owned fixed-plan receipt is read, never the script's returned JSON.
    const receipt = (step.result as { receipt?: unknown } | null)?.receipt as RagActionProposal["result"];
    append(definition.toolName, step.status, typeof parameters.projectId === "string" ? parameters.projectId : null, parameters,
      receipt && Array.isArray(receipt.resources) && receipt.value ? receipt : undefined);
  }
}

/** One bounded completion check only for an explicit request to resume unfinished work. */
export function assistantContinuationCorrection(question: string, state?: AssistantContinuation) {
  if (!state?.actions.some(action => ["confirmed", "succeeded"].includes(action.status))) return;
  if (/(?:只读|仅(?:需|做)?(?:读取|核验)|不再(?:生成|创建|写入)|不要继续|停止|取消)|\b(?:read[- ]only|do not continue|stop|cancel)\b/iu.test(question)) return;
  if (!/(?:继续|接着|补齐|完成剩余)|\b(?:continue|resume|remaining)\b/iu.test(question)
    || !/(?:补齐|未完成|缺少|剩余|原请求)|\b(?:unfinished|remaining|original request)\b/iu.test(question)) return;
  return "当前用户明确要求继续补齐尚未完成的原请求，已授权读取及登记剩余操作的待确认建议。登记建议本身不执行业务修改，不需要用户在聊天中先重复确认；只有登记成功后执行建议才必须等待用户确认。成功回执只证明其中固定操作已确认，不证明原请求全部完成。请对照原请求和本轮实时读取，检查是否仍缺步骤；若有可准备的剩余操作，用当前契约和真实结果ID登记待确认建议，再交付卡片；已确认成功的操作禁止重复准备。若已完整则据实回答；无法补齐则准确说明尚缺内容，不能只核验前序对象后当作全部完成。";
}

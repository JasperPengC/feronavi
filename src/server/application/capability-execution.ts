/** Shared fixed-action execution used by legacy cards and Code Mode steps. */
import type { RagActionProposal } from "../../shared/rag.ts";
import type { ToolDef } from "./capabilities/tools.ts";
import { DomainError } from "../../shared/errors.ts";
import { executeAssistantTool, authorizeAssistantTool, assertAssistantObservationsCurrent, rereadAssistantClosureResult, lockAssistantWorkflowRecords, type AssistantAccess } from "../services/assistant-tools.ts";
import { lockAssistantResources, assertAssistantActionCurrent, rereadAssistantActionResult, assistantActionTarget } from "../services/assistant-resource.ts";
import { lockAssistantClosureRecords } from "../services/assistant-closure.ts";
import { withIdempotency } from "../services/idempotency.service.ts";
import { listForItem } from "../services/approval.service.ts";
import { readCapabilitySnapshot } from "./tool-gateway.ts";

export async function executePreparedCapability(access: AssistantAccess, tool: ToolDef, action: RagActionProposal) {
  const target = action.target ?? assistantActionTarget(action.toolName, action.parameters);
  const targets = target ? [target] : action.targetId ? [{ kind: "workItem" as const, id: action.targetId }] : [];
  await lockAssistantClosureRecords(action);
  await lockAssistantWorkflowRecords(action);
  if (action.projectId) await lockAssistantResources(action.projectId, [...targets, ...(action.resources ?? [])]);
  await assertAssistantActionCurrent(access.actor, action);
  return withIdempotency({ actorId: access.actor.memberId, key: action.id, scope: "assistant.action", body: { toolName: action.toolName, parameters: action.parameters } }, async () => {
    const parameters: Record<string, unknown> = { ...action.parameters, userConfirmed: true };
    if (Object.hasOwn(tool.inputSchema.properties as object ?? {}, "idempotencyKey")) parameters.idempotencyKey = action.id;
    const before = await assertAssistantObservationsCurrent(access, action);
    try {
      const executed = await executeAssistantTool(access, tool, parameters);
      return (await rereadAssistantClosureResult(access, action, executed.value, { before }))
        ?? await rereadAssistantActionResult(executed.ctx.actor, tool.name, executed.value, action.projectId!);
    } catch (error) {
      if (tool.name !== "workitem.transition" || !(error instanceof DomainError) || error.code !== "BLOCKED_BY_PREREQUISITE") throw error;
      const approvalId = (error.details as { approvalId?: unknown } | null)?.approvalId;
      if (typeof approvalId !== "string" || typeof parameters.workItemId !== "string") throw error;
      const authorized = await authorizeAssistantTool(access, tool, parameters);
      const pending = (await readCapabilitySnapshot("approval.list", { workItemId: parameters.workItemId }, () => listForItem(authorized.ctx.actor, String(parameters.workItemId)))).find(item => item.id === approvalId && item.workItemId === parameters.workItemId && item.status === "PENDING");
      if (!pending) throw error;
      const current = await rereadAssistantActionResult(authorized.ctx.actor, tool.name, { id: parameters.workItemId }, action.projectId!);
      return { ...current, outcome: "approval_pending" as const, approval: { status: "PENDING" as const } };
    }
  });
}

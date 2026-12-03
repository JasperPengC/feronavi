import type { RagActionProposal, RagResourceKind } from "../../../shared/rag.ts";
import { assistantActionTarget } from "../../services/assistant-resource.ts";
import { assistantAuthorizationReadBound } from "../../services/assistant-tool-authorization.ts";
import { assistantClosureReads } from "../../services/assistant-closure.ts";
import { assistantWorkflowReads, ASSISTANT_WORKFLOW_CONTRACTS } from "../../services/assistant-workflow-contracts.ts";
import { withResourceReads } from "../../services/assistant-tools.ts";
import { CODE_LIMITS, CodeModeError } from "./limits.ts";
import { substituteCodeReferences } from "./references.ts";
import { hashCodeJson } from "./json.ts";

const resourceCost = (kind: RagResourceKind) => kind === "comment" ? 2 : 1;
export interface CodeCommitReadBaseline { toolName: string; parameters: Record<string, unknown>; value: Record<string, unknown> }
function readCost(name: string, parameters: Record<string, unknown>, pages = 1) {
  const bound = assistantAuthorizationReadBound(name, parameters);
  const hydration = name === "attachment.download" ? 1 : 0;
  const pageAcl = typeof parameters.pageId === "string" && name !== "page.getPermissions"
    || parameters.targetType === "PAGE" || parameters.resourceType === "PAGE"
    || ["page.get", "page.list", "page.revisions", "knowledge.search", "knowledge.ask"].includes(name) ? 1 : 0;
  return pages * (1 + (name === "attachment.download" ? 3 : 2) * bound.reads + hydration + pageAcl);
}
function pagesFor(name: string, parameters: Record<string, unknown>, observations: readonly CodeCommitReadBaseline[], growth: number) {
  if (!["workitem.list", "idea.list"].includes(name)) return 1;
  const prior = observations.find(row => row.toolName === name && hashCodeJson(row.parameters) === hashCodeJson(parameters));
  const value = prior?.value as { total?: number; pageSize?: number } | undefined;
  const total = value?.total ?? 0, pageSize = parameters.pageSize ?? value?.pageSize;
  if (!Number.isSafeInteger(total) || total < 0 || !Number.isSafeInteger(pageSize) || Number(pageSize) < 1) throw new CodeModeError("INVALID_BUDGET");
  return Math.max(1, Math.ceil((total + growth) / Number(pageSize)));
}

/** Derive each stage from the same authorization and before/after read contracts used at execution. */
export function codeCommitCallBound(action: RagActionProposal, baseline: readonly CodeCommitReadBaseline[] = [], deferredAuthorization = false) {
  const parameters = substituteCodeReferences(action.parameters, ref => `budget-reference:${JSON.stringify(ref)}`) as Record<string, unknown>;
  const authorization = assistantAuthorizationReadBound(action.toolName, parameters);
  const target = action.target ?? assistantActionTarget(action.toolName, parameters);
  const observations = action.observations ?? [];
  const before = observations.reduce((sum, read) => sum + readCost(read.toolName, read.parameters, pagesFor(read.toolName, read.parameters, baseline, 0)), 0);
  let after: number;
  if (ASSISTANT_WORKFLOW_CONTRACTS[action.toolName]) {
    // Only identities are inspected by these pure after-read contracts. Their
    // cardinality and authorization footprint are independent of generated IDs.
    const identity = "00000000-0000-4000-8000-000000000001";
    const raw = { id: identity, batchId: identity, project: { id: identity }, idea: { id: identity }, form: { id: identity } };
    const reads = assistantWorkflowReads(action.toolName, parameters, action.projectId, raw, { before: [...baseline] })!;
    after = reads.reduce((sum, read) => sum + readCost(read.toolName, read.parameters), 0);
  } else {
    const reads = assistantClosureReads(action.toolName, parameters, action.projectId!, action.resources ?? []);
    if (reads) {
      const complete = withResourceReads(reads, action.resources ?? []);
      after = complete.reduce((sum, read) => sum + readCost(read.toolName, read.parameters, pagesFor(read.toolName, read.parameters, baseline, action.toolName === "idea.submit" ? 1 : 0)), 0);
      if (action.toolName === "idea.submit") after += readCost("idea.get", { ideaId: "created-idea" });
      if (action.toolName === "idea.promote") after += readCost("workitem.get", { workItemId: "promoted-item" });
    } else after = action.toolName === "workitem.comment" || action.toolName === "comment.update" ? 2 : 1;
  }
  const hydration = ["attachment.upload", "import.create"].includes(action.toolName) ? 1 : 0;
  const approval = action.toolName === "workitem.transition" ? authorization.reads + 2 : 0;
  const total = (deferredAuthorization ? 3 : 2) * authorization.reads + (target ? resourceCost(target.kind) : 0) + before + hydration + 1 + authorization.resources + after + approval;
  if (!Number.isSafeInteger(total) || total < 1 || total > CODE_LIMITS.calls) throw new CodeModeError("CALL_BUDGET_EXCEEDED");
  return total;
}

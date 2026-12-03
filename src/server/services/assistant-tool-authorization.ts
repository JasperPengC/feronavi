/** 每次工具调用重验真实身份、Token和会话范围；不会授予领域权限。 */
import { DomainError } from "../../shared/errors.ts";
import type { RagBusinessEvidence } from "../../shared/rag.ts";
import { refreshCapabilityActor, refreshCapabilityContext } from "../application/capability-context.ts";
import type { Actor } from "../permission/actor.ts";
import type { ToolDef } from "../application/capabilities/tools.ts";
import {
  projectForMcpResource,
  type McpResourceKind,
} from "./mcp-resource.service.ts";
import { assertToolPolicyAllowed } from "./mcp-client.service.ts";
import { tierAllows, type TokenContext } from "./token.service.ts";
import { readAssistantResource } from "./assistant-resource.ts";
import { readCapabilitySnapshot } from "../application/tool-gateway.ts";
import { assistantClosureReferences, ASSISTANT_CLOSURE_POLICIES } from "./assistant-closure.ts";
import { ASSISTANT_WORKFLOW_CONTRACTS } from "./assistant-workflow-contracts.ts";
import {
  ASSISTANT_READ_TOOLS,
  ASSISTANT_WRITE_TOOLS,
} from "./assistant-tool-catalogue.ts";
import { codeActorPolicyHash } from "../application/code-mode/identity.ts";
import { authorizeMcpOperation } from "./mcp-operation-authorization.service.ts";
const resourceKeys: Record<string, McpResourceKind> = {
  attachmentId: "attachment",
  ruleId: "automationRule",
  formId: "intakeForm",
  submissionId: "intakeSubmission",
  fieldId: "customFieldDef",
  dashboardId: "dashboard",
  widgetId: "dashboardWidget",
  workflowId: "workflow",
  stateId: "workflowState",
  fromStateId: "workflowState",
  toStateId: "workflowState",
  transitionId: "workflowTransition",
  batchId: "importBatch",
  integrationId: "integration",
  endpointId: "webhookEndpoint",
  deliveryId: "webhookDelivery",
  savedViewId: "savedView",
  policyId: "slaPolicy",
  workItemId: "workItem",
  fromWorkItemId: "workItem",
  toWorkItemId: "workItem",
  targetIterationId: "iteration",
  ideaId: "idea",
  parentId: "workItem",
  milestoneId: "milestone",
  iterationId: "iteration",
  releaseId: "release",
  moduleId: "module",
  pageId: "page",
  commentId: "comment",
};
function argumentResourceKeys(name: string, args: Record<string, unknown>): Record<string, McpResourceKind> {
  const keys: Record<string, McpResourceKind> = { ...resourceKeys, parentId: name.startsWith("page.") ? "page" : name === "workitem.comment" ? "comment" : name.endsWith("Module") ? "module" : "workItem" };
  if (typeof args.targetId === "string") {
    const kind = ({ WORK_ITEM: "workItem", PAGE: "page", MILESTONE: "milestone", ITERATION: "iteration", IDEA: "idea", COMMENT: "comment" } as Record<string, McpResourceKind>)[String(args.targetType)];
    if (kind) keys.targetId = kind;
  }
  return keys;
}
const readableResource = (kind: McpResourceKind) => ["workItem", "milestone", "iteration", "release", "module", "page", "comment", "idea"].includes(kind);
/** Upper bound for every declared resource path, including late references and parent lookups. */
export function assistantAuthorizationReadBound(name: string, args: Record<string, unknown>) {
  let reads = 0, resources = 0;
  for (const [key, kind] of Object.entries(argumentResourceKeys(name, args))) {
    if (typeof args[key] !== "string" && !(args[key] && typeof args[key] === "object" && Object.hasOwn(args[key] as object, "$codeRef"))) continue;
    const count = kind === "comment" ? 2 : 1;
    reads += count;
    if (readableResource(kind)) resources += count;
  }
  if (ASSISTANT_CLOSURE_POLICIES[name]) {
    if (args.timeLogId || args.approvalId) { reads += 2; resources += 1; }
    else if (name === "workitem.unlink" && args.relationId) { reads += 3; resources += 2; }
  }
  return { reads, resources };
}
export interface AssistantAccess {
  actor: Actor;
  projectIds: string[];
  token?: TokenContext;
  /** 全范围会话显式开放；项目会话/受限Token不能借空白名单提升到账号范围。 */
  allowAccount?: boolean;
  artifactIds?: string[];
  credentialRefs?: string[];
  check(): Promise<void>;
}
export async function authorizeAssistantTool(
  access: AssistantAccess,
  tool: ToolDef,
  args: Record<string, unknown>,
) {
  await access.check();
  if (
    !(tool.kind === "read" ? ASSISTANT_READ_TOOLS : ASSISTANT_WRITE_TOOLS).has(
      tool.name,
    )
  )
    throw new DomainError("FORBIDDEN", "该工具未开放给助手", null);
  const current = access.token ? await refreshCapabilityContext({ actor: access.actor, token: access.token }) : { actor: await refreshCapabilityActor(access.actor), token: undefined };
  const { actor, token: liveToken } = current;
  if (liveToken) {
    if (
      liveToken.projectWhitelist.length &&
      access.projectIds.some((id) => !liveToken.projectWhitelist.includes(id))
    )
      throw new DomainError("FORBIDDEN", "令牌范围已变化", null);
    if (!tierAllows(liveToken, tool.kind))
      throw new DomainError("FORBIDDEN", "令牌档位不允许", null);
    await assertToolPolicyAllowed(liveToken.tokenId, tool.name);
  }
  let projectId =
    typeof args.projectId === "string" ? args.projectId : undefined;
  const contract = ASSISTANT_WORKFLOW_CONTRACTS[tool.name];
  let scopeKind: "project" | "personal" | "account" | "project-set" =
    contract?.scope ??
    (tool.scope === "personal"
      ? "personal"
      : tool.scope === "account"
        ? "account"
        : tool.scope === "project-set"
          ? "project-set"
          : "project");
  // Static field definitions contain no account data; retain the current project ceiling.
  if ((tool.scope === "identity" && tool.name !== "meta.fields") || tool.name === "project.list")
    scopeKind = "account";
  if (tool.name.startsWith("savedView.") && !args.projectId)
    scopeKind = "project-set";
  if (
    ["account", "personal"].includes(scopeKind) &&
    (!access.allowAccount || liveToken?.projectWhitelist.length)
  )
    throw new DomainError(
      "FORBIDDEN",
      "此能力需要全范围会话及未限制项目的令牌",
      null,
    );
  if (
    Array.isArray(args.projectIds) &&
    args.projectIds.some(
      (id) => typeof id !== "string" || !access.projectIds.includes(id),
    )
  )
    throw new DomainError("NOT_FOUND", "项目集合超出会话范围", null);
  const resources: RagBusinessEvidence["resources"] = [];
  const extra = await assistantClosureReferences(tool.name, args);
  for (const resource of extra) {
    const current = await readAssistantResource(actor, resource);
    if (
      !access.projectIds.includes(current.projectId) ||
      (projectId && current.projectId !== projectId)
    )
      throw new DomainError("NOT_FOUND", "资源不存在或不可访问", null);
    projectId = current.projectId;
    resources.push(resource);
  }
  if (tool.name === "meta.fields" && !projectId)
    projectId = access.projectIds[0];
  const keys = argumentResourceKeys(tool.name, args);
  for (const [key, kind] of Object.entries(keys))
    if (typeof args[key] === "string") {
      const readable = readableResource(kind);
      const resource = readable ? { kind: kind as RagBusinessEvidence["resources"][number]["kind"], id: args[key] } : undefined;
      const prior = resource && resources.find(item => item.kind === resource.kind && item.id === resource.id);
      const current = resource && !prior ? await readAssistantResource(actor, resource) : undefined;
      const project = prior ? projectId : current?.projectId ?? await readCapabilitySnapshot(tool.name, { resourceKind: kind, resourceId: args[key] }, () => projectForMcpResource(kind, String(args[key])));
      if (kind === "savedView" && !project) continue; // 个人视图仍由受守卫的领域读取验证所有权。
      if (!project || !access.projectIds.includes(project))
        throw new DomainError("NOT_FOUND", "资源不存在或不可访问", null);
      if (projectId && projectId !== project)
        throw new DomainError("NOT_FOUND", "资源不属于指定项目", null);
      projectId = project;
      if (resource && !prior) resources.push(resource);
    }
  if (
    scopeKind === "project" &&
    (!projectId || !access.projectIds.includes(projectId))
  )
    throw new DomainError("NOT_FOUND", "项目不存在或不可访问", null);
  if (projectId && !access.projectIds.includes(projectId))
    throw new DomainError("NOT_FOUND", "项目不存在或不可访问", null);
  if (
    scopeKind === "project-set" &&
    !projectId &&
    !access.allowAccount &&
    tool.scope !== "project-set"
  )
    throw new DomainError("FORBIDDEN", "个人资源需要全范围会话", null);
  // The caller's full actor is preserved; this token only narrows, never grants permissions.
  const token: TokenContext = {
    memberId: actor.memberId,
    tier: liveToken?.tier ?? "READ_WRITE",
    tokenId: liveToken?.tokenId ?? "assistant-session",
    ...(liveToken ? { requestIp: liveToken.requestIp } : {}),
    projectWhitelist:
      scopeKind === "account" ||
      scopeKind === "personal" ||
      (scopeKind === "project-set" && access.allowAccount)
        ? [...(liveToken?.projectWhitelist ?? [])]
        : [...access.projectIds],
  };
  const effectiveProject =
    scopeKind === "personal" || scopeKind === "account"
      ? null
      : (projectId ?? null);
  const scope =
    scopeKind === "personal" || scopeKind === "account"
      ? ({ kind: scopeKind, ownerId: actor.memberId } as const)
      : ({
          kind: scopeKind,
          projectIds: effectiveProject
            ? [effectiveProject]
            : [...access.projectIds],
        } as const);
  return {
    ctx: { actor, token },
    projectId: effectiveProject,
    resources,
    scope,
  };
}
/** After mutation, recheck the trusted parent scope instead of resolving an intentionally deleted child ID. */
export async function revalidateAssistantWrite(access: AssistantAccess, tool: ToolDef, authorized: Awaited<ReturnType<typeof authorizeAssistantTool>>) {
  await access.check();
  const { actor, token } = access.token ? await refreshCapabilityContext({ actor: access.actor, token: access.token }) : { actor: await refreshCapabilityActor(access.actor), token: undefined };
  if (!tool.name.startsWith("role.") && codeActorPolicyHash(actor) !== codeActorPolicyHash(authorized.ctx.actor)) throw new DomainError("FORBIDDEN", "操作权限已变化", null);
  if (token) {
    if (token.memberId !== actor.memberId || !tierAllows(token, "write")) throw new DomainError("FORBIDDEN", "令牌档位或归属已变化", null);
    await assertToolPolicyAllowed(token.tokenId, tool.name);
  }
  if ("ownerId" in authorized.scope) {
    if (authorized.scope.ownerId !== actor.memberId || !access.allowAccount || token?.projectWhitelist.length) throw new DomainError("FORBIDDEN", "账号范围已变化", null);
  }
  await authorizeMcpOperation(actor, tool.name, { ...(authorized.projectId ? { projectId: authorized.projectId } : {}) });
  const { listRagProjects } = await import("./rag-projects.ts");
  const visible = await listRagProjects(actor, token?.projectWhitelist.length ? token.projectWhitelist : undefined, true);
  if ((authorized.scope.projectIds ?? []).some(id => !visible.some(project => project.id === id))) throw new DomainError("FORBIDDEN", "项目范围已变化", null);
  for (const resource of authorized.resources) {
    const current = await readAssistantResource(actor, resource);
    if (!visible.some(project => project.id === current.projectId) || authorized.projectId && current.projectId !== authorized.projectId) throw new DomainError("NOT_FOUND", "操作资源已不可访问", null);
  }
}

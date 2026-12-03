import type { Actor } from "../permission/actor.ts";
import { DomainError } from "../../shared/errors.ts";
import type { RagCodePlanDecision } from "../../shared/rag-conversations.ts";
import type { TokenContext } from "./token.service.ts";
import { tierAllows } from "./token.service.ts";
import { refreshCapabilityActor, refreshCapabilityContext } from "../application/capability-context.ts";
import { listRagProjects } from "./rag-projects.ts";
import { assistantRegistry } from "./assistant-tools.ts";
import { assistantCodeAccess } from "./code-mode-access.ts";
import { codeMode } from "../application/code-mode/service.ts";
import * as messages from "../repos/rag-conversation.repo.ts";
import { getPlan, getRequest, planExecutionRequest } from "../repos/code-mode.repo.ts";

const notFound = () => new DomainError("NOT_FOUND", "计划不存在或不可访问", null);
async function planAccess(actor: Actor, conversationId: string, requestId: string, planId: string, allowedProjectIds?: string[], initialToken?: TokenContext) {
  let current = actor, token = initialToken;
  const check = async () => {
    const refreshed = initialToken ? await refreshCapabilityContext({ actor, token: initialToken }) : { actor: await refreshCapabilityActor(actor), token: undefined };
    current = refreshed.actor; token = refreshed.token;
    if (token && token.memberId !== actor.memberId) throw notFound();
    const projects = await listRagProjects(current, allowedProjectIds, true);
    return messages.withConversationLock(actor.memberId, conversationId, async conversation => {
      if (!conversation || conversation.deletedAt || conversation.toolMode !== "code"
        || allowedProjectIds && (!conversation.projectId || !allowedProjectIds.includes(conversation.projectId))) throw notFound();
      const message = await messages.findMessage(conversationId,requestId);
      if (message?.status !== "completed" || !message.reply?.ok
        || !message.reply.codeExecutions?.some(execution => execution.plan?.planId === planId)) throw notFound();
      if (message.reply.scope.projectIds.some(id => !projects.some(project => project.id === id) || token?.projectWhitelist.length && !token.projectWhitelist.includes(id))) throw notFound();
      return { conversation, message };
    });
  };
  const { conversation, message } = await check();
  const access = await assistantCodeAccess({ actor: current, projectIds: conversation.projectId ? [conversation.projectId] : message.reply!.scope.projectIds,
    allowAccount: !conversation.projectId && !token?.projectWhitelist.length,
    artifactIds: message.requestMetadata?.artifactIds, credentialRefs: message.requestMetadata?.credentialRefs,
    get token() { return token; }, check: async () => { await check(); },
  }, { namespace: conversationId, tools: await assistantRegistry() });
  const stored = await getPlan(access.principal,planId);
  const link = message.reply!.codeExecutions!.find(execution => execution.plan?.planId === planId)!;
  const execution = await getRequest(access.principal,link.requestId);
  if (execution.id !== link.executionId || stored.plan.requestId !== execution.id || stored.plan.hash !== link.plan!.hash || stored.plan.version !== link.plan!.version) throw notFound();
  return access;
}
export async function readCodePlan(actor: Actor, conversationId: string, requestId: string, planId: string, allowedProjectIds?: string[], token?: TokenContext, control = true) {
  return codeMode.readPlan(await planAccess(actor,conversationId,requestId,planId,allowedProjectIds,token),planId,control);
}
export async function decideCodePlan(actor: Actor, conversationId: string, requestId: string, planId: string, decision: RagCodePlanDecision, allowedProjectIds?: string[], token?: TokenContext) {
  if (token && !tierAllows(token,"write")) throw new DomainError("FORBIDDEN","令牌档位不允许确认",null);
  const access = await planAccess(actor,conversationId,requestId,planId,allowedProjectIds,token);
  if (decision.decision === "reject") return codeMode.reject(access,planId,decision.hash,decision.version);
  await codeMode.commit(access,{requestId:decision.requestId,planId,hash:decision.hash,version:decision.version,userConfirmed:true});
  return codeMode.readPlan(access,planId);
}
export async function cancelCodePlan(actor: Actor, conversationId: string, requestId: string, planId: string, allowedProjectIds?: string[], token?: TokenContext) {
  const access=await planAccess(actor,conversationId,requestId,planId,allowedProjectIds,token);
  const request=await planExecutionRequest(access.principal,planId);
  if (request) await codeMode.cancel(access,request.requestKey);
  return codeMode.readPlan(access,planId);
}

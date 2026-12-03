import type { CodeReadRecovery } from "../../shared/code-mode.ts";
import { encodeCodeJson } from "../application/code-mode/json.ts";
import { CODE_LIMITS } from "../application/code-mode/limits.ts";
import type { Actor } from "../permission/actor.ts";
import type { CodeAccess, CodeRecordContent } from "../application/code-mode/types.ts";
import type { RagActionProposal, RagChatResult } from "../../shared/rag.ts";
import { codeActorPolicyHash } from "../application/code-mode/identity.ts";
import { DomainError } from "../../shared/errors.ts";
import { readAssistantResource } from "./assistant-resource.ts";
import { assertAssistantReplyReadable } from "./assistant-access.ts";
import { describeAssistantArtifacts } from "./assistant-artifact.service.ts";
import { listRagProjects } from "./rag-projects.ts";

/** A role/field policy change invalidates cached detail until a new execution produces current evidence. */
export async function revalidateCodeRecordContent(access: CodeAccess, actor: Actor, content?: CodeRecordContent) {
  if (!content) return;
  if (!content.policy || content.policy.version !== 1 || content.policy.actorPolicyHash !== codeActorPolicyHash(actor))
    throw new DomainError("FORBIDDEN", "执行资料的授权依据已变化", null);
  const evidence = [];
  const recovery: CodeReadRecovery = { complete: true, reads: [] };
  for (const read of content.policy.reads) {
    const tool = access.tools.find(tool => tool.name === read.toolName && tool.kind === "read");
    if (!tool || !await access.canDiscover(tool)) throw new DomainError("FORBIDDEN", "资料读取能力已变化", null);
    const value = await access.read(read.toolName, read.parameters);
    if (content.recoverReads && recovery.complete) {
      try {
        const next = { toolName: read.toolName, parameters: read.parameters, observedAt: new Date().toISOString(), value };
        encodeCodeJson([...recovery.reads, next], { bytes: CODE_LIMITS.envelopeBytes });
        recovery.reads.push(next);
      } catch { recovery.reads = []; recovery.complete = false; }
    }
    for (const resource of read.resources) {
      // The shared reply checker batches the same live work-item visibility
      // checks across both earlier reads and plan targets. Keep other resource
      // policies on their existing domain readers, including page ACLs.
      if (resource.kind === "workItem") continue;
      const current = await readAssistantResource(actor, resource);
      if (!access.principal.projectIds.includes(current.projectId)) throw new DomainError("NOT_FOUND", "资料范围已变化", null);
    }
    evidence.push({ toolName: read.toolName, scope: { kind: "project-set", projectIds: access.principal.projectIds },
      resources: read.resources.filter(resource => resource.kind === "workItem") });
  }
  if (content.policy.actorPolicyHash !== await access.actorPolicyHash()) throw new DomainError("FORBIDDEN", "执行资料的权限已变化", null);
  const actions: RagActionProposal[] = [];
  for (const step of content.plan?.document?.steps ?? []) {
    const preparation = step.preparation as unknown as { action: RagActionProposal };
    if (!preparation?.action) throw new DomainError("FORBIDDEN", "计划授权依据不完整", null);
    const action = structuredClone(preparation.action);
    const saved = content.plan!.steps.find(saved => saved.stepId === step.stepId);
    if (saved?.result && typeof saved.result === "object" && !Array.isArray(saved.result)) {
      action.result = saved.result.receipt as unknown as RagActionProposal["result"];
      action.status = "confirmed";
    }
    if (saved?.status === "pending") {
      const artifactId = action.parameters.artifactId, credentialRef = action.parameters.credentialRef;
      if (typeof artifactId === "string" || typeof credentialRef === "string") await describeAssistantArtifacts(actor,
        { ...(typeof artifactId === "string" ? { artifactIds: [artifactId] } : {}), ...(typeof credentialRef === "string" ? { credentialRefs: [credentialRef] } : {}) },
        access.principal.projectIds, access.assistant.token);
    }
    actions.push(action);
  }
  // New project IDs originate only in durable, verified creation receipts, and still require current visibility.
  const createdProjectIds = actions.filter(action => ["project.create", "projectTemplate.createProject"].includes(action.toolName))
    .flatMap(action => action.result?.projectIds ?? []);
  let projectIds = access.principal.projectIds;
  if (createdProjectIds.length) {
    if (!access.assistant.allowAccount || access.assistant.token?.projectWhitelist.length) throw new DomainError("FORBIDDEN", "新项目结果范围不可访问", null);
    const visible = await listRagProjects(actor, undefined, true);
    if (createdProjectIds.some(id => !visible.some(project => project.id === id))) throw new DomainError("NOT_FOUND", "新项目结果不可访问", null);
    projectIds = [...new Set([...projectIds, ...createdProjectIds])];
  }
  await assertAssistantReplyReadable(actor, { scope: { projectIds }, evidence, actions } as RagChatResult, projectIds, access.assistant.token);
  if (content.policy.actorPolicyHash !== await access.actorPolicyHash()) throw new DomainError("FORBIDDEN", "执行资料的权限已变化", null);
  if (content.recoverReads) return recovery;
}

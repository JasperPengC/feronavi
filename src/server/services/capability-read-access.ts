import type { ToolCtx, ToolDef } from "../application/capabilities/tools.ts";
import { collectCapabilityResources } from "../application/capabilities/resources.ts";
import { readCapabilitySnapshot } from "../application/tool-gateway.ts";
import { assertPagesReadable } from "./page-access.service.ts";
import { projectAllowed } from "./token.service.ts";
import { DomainError } from "../../shared/errors.ts";
import { assertTokenScope } from "../application/capabilities/guard.ts";
import * as projects from "../repos/project.repo.ts";
import { readAssistantResource } from "./assistant-resource.ts";

/** Both transports verify mutable project membership and page ACLs before delivery. */
export async function assertCapabilityReadResult(ctx: ToolCtx, tool: ToolDef, args: Record<string, unknown>, result: unknown) {
  if (tool.kind !== "read") return;
  const value = tool.resultEnvelope && result && typeof result === "object" ? (result as Record<string, unknown>).result : result;
  const checked = new Set<string>();
  const checkProject = async (projectId: string) => {
    if (checked.has(projectId)) return;
    if (!projectAllowed(ctx.token, projectId) || !await projects.findById(projectId)
      || !await projects.isVisibleTo(ctx.actor.memberId, projectId, ctx.actor.grants.some(grant => grant.scopeType === "ORG"))) throw new DomainError("NOT_FOUND", "资料范围已变化", null);
    checked.add(projectId);
  };
  await assertTokenScope(ctx, tool.name, args, tool.scope, checkProject);
  const commentIds = new Set<string>();
  if (typeof args.commentId === "string") commentIds.add(args.commentId);
  if (args.targetType === "COMMENT" && typeof args.targetId === "string") commentIds.add(args.targetId);
  if (args.resourceType === "COMMENT" && typeof args.resourceId === "string") commentIds.add(args.resourceId);
  for (const id of commentIds) await checkProject((await readAssistantResource(ctx.actor, { kind: "comment", id })).projectId);
  if (tool.name === "attachment.download" && typeof args.attachmentId === "string") {
    const { getMetadata } = await import("./attachment.service.ts");
    await getMetadata(ctx.actor, args.attachmentId);
  }
  if (value && typeof value === "object" && !Array.isArray(value)) {
    const row = value as Record<string, unknown>;
    if (typeof row.projectId === "string") await checkProject(row.projectId);
    if (tool.name === "project.list" && Array.isArray(row.items))
      for (const project of row.items) if (project && typeof project.id === "string") await checkProject(project.id);
  }
  const pageIds = collectCapabilityResources(tool.name, value, typeof args.projectId === "string" ? args.projectId : null)
    .filter(resource => resource.kind === "page").map(resource => resource.id);
  // Permission administrators can inspect/repair an ACL without reading its page.
  if (typeof args.pageId === "string" && tool.name !== "page.getPermissions") pageIds.push(args.pageId);
  if (args.resourceType === "PAGE" && typeof args.resourceId === "string") pageIds.push(args.resourceId);
  if (args.targetType === "PAGE" && typeof args.targetId === "string") pageIds.push(args.targetId);
  if (pageIds.length) await readCapabilitySnapshot("page.get", { pageIds: [...new Set(pageIds)] }, async () => {
    const rows = await assertPagesReadable(ctx.actor, pageIds);
    for (const row of rows) await checkProject(row.projectId);
    return { verified: true, count: new Set(pageIds).size };
  });
}

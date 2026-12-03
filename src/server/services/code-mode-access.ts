import type { CodeJson } from "../../shared/code-mode.ts";
import { DomainError } from "../../shared/errors.ts";
import type { ToolCtx, ToolDef } from "../application/capabilities/tools.ts";
import { invokeCapability } from "../application/tool-gateway.ts";
import { tokenCapabilityAccess } from "../application/token-capability-access.ts";
import { refreshCapabilityActor, refreshCapabilityContext } from "../application/capability-context.ts";
import { codeStepOutputSchema } from "../application/code-mode/plans.ts";
import { codeReadOutputSchema } from "../application/code-mode/read-output.ts";
import { encodeCodeJson } from "../application/code-mode/json.ts";
import { codeToolExclusion } from "../application/code-mode/catalogue.ts";
import type { CodeAccess } from "../application/code-mode/types.ts";
import { tierAllows } from "./token.service.ts";
import { deniedMcpTools } from "./mcp-client.service.ts";
import { listRagProjects } from "./rag-projects.ts";
import { assistantInputSchema } from "./assistant-model-tools.ts";
import { ASSISTANT_WRITE_TOOLS, ASSISTANT_READ_TOOLS } from "./assistant-tool-catalogue.ts";
import { executeAssistantTool, type AssistantAccess } from "./assistant-tools.ts";
import { revalidateCodeRecordContent } from "./code-mode-record-access.ts";
import { codeActorPolicyHash } from "../application/code-mode/identity.ts";

export function codeInputSchema(tool: CodeAccess["tools"][number]) {
  const schema = assistantInputSchema(tool);
  if (!tool.scope || tool.scope === "project-set") schema.properties = { projectId: { type: "string", format: "uuid", description: "固定的项目范围；延迟引用必须提供" }, ...schema.properties };
  if (schema.properties) delete schema.properties.idempotencyKey;
  schema.required = schema.required?.filter(key => key !== "idempotencyKey");
  return schema;
}
export const assistantCodeScope = (conversationId: string, token?: { tokenId: string }) => `${conversationId}:${token?.tokenId ?? "cookie"}`;
export async function assistantCodeAccess(assistant: AssistantAccess, options: { namespace: string; tools: readonly ToolDef[]; read?: (name: string, parameters: Record<string, unknown>) => Promise<unknown> }): Promise<CodeAccess> {
  let token = assistant.token, denied = token ? await deniedMcpTools(token.tokenId) : new Set<string>();
  let actor = assistant.actor;
  const check = async () => {
    await assistant.check();
    const current = assistant.token ? await refreshCapabilityContext({ actor: assistant.actor, token: assistant.token }) : { actor: await refreshCapabilityActor(assistant.actor), token: undefined };
    actor = current.actor; token = current.token;
    denied = token ? await deniedMcpTools(token.tokenId) : new Set<string>();
  };
  const canDiscover = async (tool: ToolDef) => !codeToolExclusion(tool)
    && (tool.kind === "read" ? ASSISTANT_READ_TOOLS : ASSISTANT_WRITE_TOOLS).has(tool.name)
    && (!token || tierAllows(token, tool.kind) && !denied.has(tool.name))
    && (!["account", "personal"].includes(tool.scope ?? "") || !!assistant.allowAccount && !token?.projectWhitelist.length);
  const read = async (name: string, parameters: Record<string, unknown>, observe: boolean) => {
    const tool = options.tools.find(tool => tool.name === name && tool.kind === "read");
    if (!tool || !await canDiscover(tool)) throw new DomainError("FORBIDDEN", "该读取能力未开放", null);
    const value = observe && options.read ? await options.read(name, parameters) : (await executeAssistantTool(assistant, tool, parameters)).value;
    return JSON.parse(encodeCodeJson(value, { domain: true }));
  };
  const access: CodeAccess = {
    assistant, tools: options.tools,
    principal: { memberId: assistant.actor.memberId, origin: "assistant", credentialScope: assistantCodeScope(options.namespace, token), projectIds: [...assistant.projectIds] },
    check, canDiscover, inputSchema: codeInputSchema,
    actorPolicyHash: async () => { await check(); return codeActorPolicyHash(actor); },
    outputSchema: tool => tool.kind === "write" ? codeStepOutputSchema(tool) : codeReadOutputSchema(tool),
    read: (name, parameters) => read(name, parameters, true),
    revalidateRecord: async (projectIds, toolNames, content) => {
      await check();
      const visible = await listRagProjects(actor, token?.projectWhitelist.length ? token.projectWhitelist : undefined, true);
      if (projectIds.some(id => !assistant.projectIds.includes(id) || !visible.some(project => project.id === id))) throw new DomainError("NOT_FOUND", "执行资料不存在或不可访问", null);
      for (const name of new Set(toolNames)) {
        const tool = options.tools.find(tool => tool.name === name);
        if (!tool || !await canDiscover(tool)) throw new DomainError("FORBIDDEN", "执行资料权限已变化", null);
      }
      // Revalidation uses the same guarded gateway and current turn budget,
      // but does not register fresh user-facing evidence or plan observations.
      return revalidateCodeRecordContent({ ...access, read: (name, parameters) => read(name, parameters, false) }, actor, content);
    },
  };
  await check();
  return access;
}
export async function tokenCodeAccess(initial: ToolCtx, tools: readonly ToolDef[]): Promise<CodeAccess> {
  const current = () => refreshCapabilityContext(initial);
  const live = await current();
  let discovery = live, denied = await deniedMcpTools(live.token.tokenId);
  const projects = await listRagProjects(live.actor, live.token.projectWhitelist.length ? live.token.projectWhitelist : undefined, true);
  const principal = { memberId: live.actor.memberId, origin: "token" as const, credentialScope: live.token.tokenId, projectIds: projects.map(project => project.id) };
  const assistant: AssistantAccess = { actor: live.actor, token: live.token, projectIds: principal.projectIds,
    allowAccount: !live.token.projectWhitelist.length, check: async () => { await current(); } };
  const gateway = tokenCapabilityAccess(initial);
  const access: CodeAccess = {
    principal, assistant, tools,
    actorPolicyHash: async () => codeActorPolicyHash((await current()).actor),
    check: async () => { discovery = await current(); denied = await deniedMcpTools(discovery.token.tokenId); },
    canDiscover: async tool => {
      if (codeToolExclusion(tool) || tool.kind === "write" && !ASSISTANT_WRITE_TOOLS.has(tool.name)) return false;
      const live = discovery;
      if (!tierAllows(live.token, tool.kind) || (["account", "personal"].includes(tool.scope ?? "") && live.token.projectWhitelist.length)) return false;
      return !denied.has(tool.name);
    },
    inputSchema: codeInputSchema,
    outputSchema: tool => tool.kind === "write" ? codeStepOutputSchema(tool) : codeReadOutputSchema(tool),
    revalidateRecord: async (projectIds, names, content) => {
      const live = await current();
      const currentDenied = await deniedMcpTools(live.token.tokenId);
      const visible = await listRagProjects(live.actor, live.token.projectWhitelist.length ? live.token.projectWhitelist : undefined, true);
      if (projectIds.some(id => !visible.some(project => project.id === id))) throw new DomainError("NOT_FOUND", "执行资料不存在或不可访问", null);
      for (const name of new Set(names)) {
        const tool = tools.find(tool => tool.name === name);
        if (!tool || currentDenied.has(name) || !tierAllows(live.token, tool.kind)
          || ["account", "personal", "identity"].includes(tool.scope ?? "") && live.token.projectWhitelist.length) throw new DomainError("FORBIDDEN", "执行资料权限已变化", null);
      }
      return revalidateCodeRecordContent(access, live.actor, content);
    },
    read: async (name, parameters) => {
      const tool = tools.find(tool => tool.name === name && tool.kind === "read")!;
      if (ASSISTANT_READ_TOOLS.has(name) && ["attachment.download", "project.report"].includes(name)) {
        return JSON.parse(encodeCodeJson((await executeAssistantTool(assistant, tool, parameters)).value, { domain: true }));
      }
      const args = { ...parameters };
      if (!Object.hasOwn(tool.inputSchema.properties ?? {}, "projectId")) delete args.projectId;
      const result = await invokeCapability(gateway, tool, args);
      // Validate the exact generated contract in addition to the legacy MCP compatibility contract.
      const { AjvJsonSchemaValidator } = await import("@modelcontextprotocol/sdk/validation/ajv");
      const value = tool.resultEnvelope ? result.result : result;
      if (!new AjvJsonSchemaValidator().getValidator(codeReadOutputSchema(tool))(value).valid) throw new DomainError("INTERNAL", "精确工具结果契约不匹配", null);
      return value as CodeJson;
    },
  };
  return access;
}

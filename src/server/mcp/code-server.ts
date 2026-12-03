import { withToolMetering } from "../services/ai-metering.ts";
import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { CallToolRequestSchema, ListToolsRequestSchema, ListResourcesRequestSchema, ListResourceTemplatesRequestSchema, ReadResourceRequestSchema, McpError, ErrorCode } from "@modelcontextprotocol/sdk/types.js";
import { z } from "zod";
import { CODE_MODE_VERSION, codeSearchSchema, codeExecuteSchema, codeCommitSchema } from "../../shared/code-mode.ts";
import { codeMode } from "../application/code-mode/service.ts";
import { CodeExecutionContext, safeCodeError, withCodeContext } from "../application/code-mode/context.ts";
import { CodeModeError } from "../application/code-mode/limits.ts";
import type { CodeAccess } from "../application/code-mode/types.ts";
import { CODE_GUEST_API_GUIDE } from "../application/code-mode/guide.ts";

const GUIDE = `Code Mode v1。用code.search按业务词发现工具，再用names请求最多3个精确契约。
${CODE_GUEST_API_GUIDE}
先查看完整计划资源，向用户展示所有步骤、字段和范围，获得明确确认后才能code.commit。userConfirmed是客户端对确认的声明，客户端负责确保确实经过用户确认，不能由模型自行决定。
写计划不可变，commit不重跑源码。失联/超时先读取请求状态；不能自动重试业务操作。审批待处理、部分成功和unknown都不是全部完成。取消只阻止尚未开始的步骤。
结果中的execution和facts是宿主事实，不能用脚本返回值代替。分页是否完整按facts判定；多次读取不代表同一事务快照。`;
const definitions = [
  { name: "code.search", description: "先将原业务问题放入query搜索授权能力；用候选完整names补查精确契约。通常省略limit和responseBytes；空查询只有领域导航，重复空查询不会取得业务契约", inputSchema: z.toJSONSchema(codeSearchSchema) },
  { name: "code.execute", description: "执行受控JavaScript读取、聚合和准备固定写计划；不执行业务写入", inputSchema: z.toJSONSchema(codeExecuteSchema) },
  { name: "code.commit", description: "用户确认完整保存计划后按planId/hash/version提交；不得自动重试或由模型自行确认", inputSchema: z.toJSONSchema(codeCommitSchema) },
];
export function buildCodeMcpServer(access: CodeAccess, outerCheck?: (name: string) => Promise<void>, signal?: AbortSignal) {
  const server = new Server({ name: "feronavi-code", version: "1.0.0" }, {
    capabilities: { tools: {}, resources: {}, experimental: { feronaviCodeMode: { version: CODE_MODE_VERSION, cancellation: "http", stateResources: true } } }, instructions: GUIDE,
  });
  server.setRequestHandler(ListToolsRequestSchema, async () => ({ tools: definitions }));
  server.setRequestHandler(ListResourcesRequestSchema, async () => ({ resources: [{ uri: "feronavi://code/guide", name: "code-mode-guide", mimeType: "text/plain" }] }));
  server.setRequestHandler(ListResourceTemplatesRequestSchema, async () => ({ resourceTemplates: [
    { uriTemplate: "feronavi://code/requests/{requestId}", name: "code-request", mimeType: "application/json" },
    { uriTemplate: "feronavi://code/plans/{planId}", name: "code-plan", mimeType: "application/json" },
  ] }));
  server.setRequestHandler(ReadResourceRequestSchema, async request => {
    try {
      const uri = request.params.uri;
      await outerCheck?.("code.search");
      if (uri === "feronavi://code/guide") return { contents: [{ uri, mimeType: "text/plain", text: GUIDE }] };
      const match = /^feronavi:\/\/code\/(requests|plans)\/([^/]+)$/u.exec(uri);
      if (!match) throw new CodeModeError("NOT_FOUND");
      let decoded: string;
      try { decoded = decodeURIComponent(match[2]!); } catch { throw new CodeModeError("VALIDATION"); }
      const id = (match[1] === "plans" ? z.string().uuid() : z.string().min(1).max(128)).parse(decoded);
      const result = match[1] === "requests" ? await codeMode.readRequest(access, id) : await codeMode.readPlan(access, id);
      return { contents: [{ uri, mimeType: "application/json", text: JSON.stringify(result) }] };
    } catch (error) {
      const safe = error instanceof z.ZodError ? safeCodeError(new CodeModeError("VALIDATION"), "resource") : safeCodeError(error, "resource");
      throw new McpError(ErrorCode.InternalError, `${safe.code}: ${safe.message}`, safe);
    }
  });
  server.setRequestHandler(CallToolRequestSchema, async request => withToolMetering(access.principal.memberId, "code", request.params.name, async () => {
    const { name, arguments: args } = request.params;
    let execution: { requestId: string; context: CodeExecutionContext } | undefined;
    try {
      await outerCheck?.(name);
      let result: unknown;
      if (name === "code.search") result = await codeMode.search(access, codeSearchSchema.parse(args ?? {}));
      else if (name === "code.execute") {
        const input = codeExecuteSchema.parse(args);
        execution = { requestId: input.requestId, context: new CodeExecutionContext() };
        result = await codeMode.execute(access, input, execution.context, signal);
      }
      else if (name === "code.commit") result = await codeMode.commit(access, codeCommitSchema.parse(args));
      else throw new CodeModeError("NOT_FOUND");
      return { content: [{ type: "text", text: JSON.stringify(result) }], structuredContent: result as Record<string, unknown> };
    } catch (error) {
      const safe = error instanceof z.ZodError ? safeCodeError(new CodeModeError("VALIDATION"), name === "code.search" ? "search" : name) : safeCodeError(error, name);
      if (execution && error instanceof CodeModeError && ["execute", "parameters", "result"].includes(error.phase ?? "") && !signal?.aborted) {
        try {
          // As in the assistant, disclosure revalidates the stored resource
          // policy and consumes the original execution's remaining budget.
          const state = await withCodeContext(execution.context, () => codeMode.readRequest(access, execution!.requestId, false));
          if (!state.plan && ["failed", "cancelled"].includes(state.execution.status)) {
            const value = { ...state, error: safe };
            return { isError: true, content: [{ type: "text", text: JSON.stringify(value) }], structuredContent: value };
          }
        } catch { /* A failed revalidation must not disclose historical facts. */ }
      }
      return { isError: true, content: [{ type: "text", text: JSON.stringify(safe) }], structuredContent: { error: safe } };
    }
  }, result => "isError" in result && result.isError === true));
  return server;
}

// @vitest-environment node
import { expect, it, vi } from "vitest";
vi.mock('../src/server/services/ai-usage.service.ts',()=>({beginAiCall:async()=>"call",settleAiCall:async()=>{}}));
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { buildCodeMcpServer } from "../src/server/mcp/code-server.ts";
import type { CodeAccess } from "../src/server/application/code-mode/types.ts";
import { CodeModeError } from "../src/server/application/code-mode/limits.ts";
import { currentCodeContext } from "../src/server/application/code-mode/context.ts";
const fake = vi.hoisted(() => ({ execute: vi.fn(), readRequest: vi.fn() }));
vi.mock("../src/server/application/code-mode/service.ts", () => ({ codeMode: fake }));

const fact = { toolName: "testCase.list", phase: "read", complete: false, error: { code: "VALIDATION" } };
async function call(options: { deny?: boolean; args?: Record<string, unknown> } = {}) {
  const [ct, st] = InMemoryTransport.createLinkedPair();
  const server = buildCodeMcpServer({principal:{memberId:"actor"}} as CodeAccess, options.deny ? async () => { throw new CodeModeError("FORBIDDEN"); } : undefined);
  const client = new Client({ name: "test", version: "1" });
  try {
    await server.connect(st); await client.connect(ct);
    return await client.callTool({ name: "code.execute", arguments: options.args ?? { requestId: "r", code: "return null;" } });
  } finally { await client.close(); await server.close(); }
}
it("外部脚本失败返回经权限复核的宿主回执，恢复读取沿用执行预算", async () => {
  fake.execute.mockImplementation(async (_access, _input, context) => {
    context?.budget.reserve();
    throw new CodeModeError("VALIDATION", "VALIDATION", "execute");
  });
  fake.readRequest.mockImplementation(async () => {
    expect(currentCodeContext()?.budget.used).toBe(1);
    return { version: 1, result: null, facts: [fact], plan: null, execution: { requestId: "r", status: "failed", incomplete: true } };
  });
  const reply = await call();
  expect(reply.isError).toBe(true);
  expect(reply.structuredContent).toMatchObject({ result: null, facts: [fact], plan: null, execution: { status: "failed" }, error: { code: "VALIDATION" } });
});
it.each(["denied", "running", "invalid", "outer-policy", "unstarted-conflict", "plan"])("%s时不公开失败事实或旧回执", async kind => {
  fake.execute.mockRejectedValue(kind === "unstarted-conflict" ? new CodeModeError("CONFLICT") : new CodeModeError("VALIDATION", "VALIDATION", "execute"));
  fake.readRequest.mockImplementation(async () => {
    if (kind === "denied") throw new CodeModeError("FORBIDDEN");
    return { result: "private", facts: [fact], plan: kind === "plan" ? { planId: "private" } : null, execution: { status: kind === "running" ? "running" : "failed" } };
  });
  const reply = await call({ deny: kind === "outer-policy", args: kind === "invalid" ? { requestId: "r" } : undefined });
  expect(reply.isError).toBe(true);
  expect(reply.structuredContent).not.toHaveProperty("facts");
  expect(JSON.stringify(reply)).not.toContain("private");
});

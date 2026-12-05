// @vitest-environment node
import { expect, it } from "vitest";
import { once } from "node:events";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { mcpAgentLauncher } from "../scripts/lib/mcp-agent-launcher.mjs";

it("Tools 验收启动器覆盖继承的 Code 模式，让业务工具可发现、可调用且被记录", async () => {
  const paths: string[] = [];
  const server = createServer(async (request, response) => {
    paths.push(request.url!);
    let body = "";
    for await (const chunk of request) body += chunk;
    const message = JSON.parse(body);
    if (message.id === undefined) {
      response.writeHead(202).end();
      return;
    }
    const result =
      message.method === "initialize"
        ? {
            protocolVersion: "2025-03-26",
            capabilities: {
              tools: {},
              experimental: { feronaviCodeMode: { version: 1 } },
            },
            serverInfo: { name: "fixture", version: "1" },
          }
        : message.method === "tools/list"
          ? {
              tools: [
                {
                  name: request.url?.endsWith("/code")
                    ? "code.execute"
                    : "whoami",
                  inputSchema: { type: "object", properties: {} },
                },
              ],
            }
          : { content: [{ type: "text", text: '{"name":"验收成员"}' }] };
    response.setHeader("content-type", "application/json");
    response.end(JSON.stringify({ jsonrpc: "2.0", id: message.id, result }));
  });
  const tempDir = await mkdtemp(join(tmpdir(), "feronavi-agent-launcher-"));
  const client = new Client({ name: "launcher-regression", version: "1" });
  try {
    server.listen(0, "127.0.0.1");
    await once(server, "listening");
    const address = server.address();
    if (!address || typeof address === "string")
      throw new Error("TEST_ADDRESS_INVALID");
    const bridgeSecretPath = join(tempDir, "secret.json");
    const tracePath = join(tempDir, "trace.jsonl");
    const launcher = join(tempDir, "launcher.mjs");
    await writeFile(
      bridgeSecretPath,
      JSON.stringify({
        url: `http://127.0.0.1:${address.port}/reverse`,
        token: "fixture-token",
      }),
      { mode: 0o600 },
    );
    await writeFile(
      launcher,
      mcpAgentLauncher({
        bridgeSecretPath,
        tracePath,
        tempDir,
        traceModule: pathToFileURL(resolve("scripts/lib/mcp-agent-trace.mjs"))
          .href,
        bridgePath: resolve("packages/feronavi-mcp/bin/feronavi-mcp.mjs"),
      }),
    );
    await client.connect(
      new StdioClientTransport({
        command: process.execPath,
        args: [launcher],
        stderr: "pipe",
        env: { FERONAVI_MODE: "code" },
      }),
    );
    expect((await client.listTools()).tools.map((tool) => tool.name)).toContain(
      "whoami",
    );
    expect(await client.callTool({ name: "whoami", arguments: {} })).toEqual({
      content: [{ type: "text", text: '{"name":"验收成员"}' }],
    });
    expect(paths.length).toBeGreaterThanOrEqual(3);
    expect(new Set(paths)).toEqual(new Set(["/reverse/api/v1/mcp"]));
    expect(JSON.parse((await readFile(tracePath, "utf8")).trim())).toEqual({
      toolName: "whoami",
      success: true,
    });
  } finally {
    await client.close();
    server.closeAllConnections();
    await new Promise<void>((resolveClose) =>
      server.close(() => resolveClose()),
    );
    await rm(tempDir, { recursive: true, force: true });
  }
});

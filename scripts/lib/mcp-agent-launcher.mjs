import { join } from "node:path";

/** 真实 Tools 验收使用的 stdio 启动器；本地和 npx 桥接共享配置。 */
export function mcpAgentLauncher({
  bridgeSecretPath,
  tracePath,
  traceModule,
  bridgePath,
  tempDir,
  bridgePackage,
}) {
  return [
    'import { readFileSync } from "node:fs";',
    `const secret = JSON.parse(readFileSync(${JSON.stringify(bridgeSecretPath)}, "utf8"));`,
    "process.env.FERONAVI_URL = secret.url;",
    "process.env.FERONAVI_TOKEN = secret.token;",
    'process.env.FERONAVI_MODE = "tools";',
    `process.env.FERONAVI_TEST_MCP_TRACE = ${JSON.stringify(tracePath)};`,
    'process.env.FERONAVI_TEST_MCP_ENDPOINT = `${secret.url.replace(/\\/+$/, "")}/api/v1/mcp`;',
    ...(bridgePackage
      ? [
          'const { spawn } = await import("node:child_process");',
          `process.env.NODE_OPTIONS = [process.env.NODE_OPTIONS, ${JSON.stringify("--import=" + traceModule)}].filter(Boolean).join(" ");`,
          `const child = spawn("npx", ${JSON.stringify(["--yes", "--cache", join(tempDir, "npm-cache"), "--package", bridgePackage, "--", "feronavi-mcp"])}, { stdio: "inherit", env: process.env });`,
          'for (const signal of ["SIGINT", "SIGTERM"]) process.on(signal, () => child.kill(signal));',
          'child.on("error", () => { process.stderr.write("npx bridge failed to start\\n"); process.exitCode = 1; });',
          'child.on("exit", code => { process.exitCode = code ?? 1; });',
        ]
      : [
          `await import(${JSON.stringify(traceModule)});`,
          `await import(${JSON.stringify(bridgePath)});`,
        ]),
    "",
  ].join("\n");
}

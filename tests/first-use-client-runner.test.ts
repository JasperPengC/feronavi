import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it } from "vitest";
import { cleanupClientRun, codexServerNames, codexDisableOverrides, representativeTaskPassed } from "../scripts/lib/first-use-client-runner.mjs";

it("证据写入失败或一个清理失败仍尝试后续资源，保留全部失败", async () => {
  const events: string[] = [];
  const errors = await cleanupClientRun([
    ["token", async () => { events.push("token"); throw new Error("temporary"); }],
    ["secret", async () => { events.push("secret"); }],
    ["app", async () => { events.push("app"); }],
    ["database", async () => { events.push("database"); }],
    ["evidence", async () => { events.push("evidence"); throw new Error("ENOSPC"); }],
  ]);
  expect(events).toEqual(["token", "secret", "app", "database", "evidence"]);
  expect(errors).toEqual(["token", "evidence"]);
});

it("完整TOML解析识别引用名称和内联继承MCP，损坏配置拒绝继续", async () => {
  const directory = await mkdtemp(join(tmpdir(), "feronavi-client-config-"));
  const file = join(directory, "config.toml");
  try {
    await writeFile(file, '[mcp_servers]\ninline={command="example"}\n[mcp_servers."quoted.server"]\ncommand="example"\n[mcp_servers.feronavi]\ncommand="example"\n');
    const names = codexServerNames(file, process.env.PYTHON_BIN ?? "python3");
    expect(names.sort()).toEqual(["feronavi", "inline", "quoted.server"]);
    await writeFile(file, '[mcp_servers."broken]\n');
    expect(() => codexServerNames(file, process.env.PYTHON_BIN ?? "python3")).toThrow("CODEX_CONFIG_PARSE_UNAVAILABLE");
  } finally { await rm(directory, { recursive: true, force: true }); }
});

it("客户端必须先核对身份项目和对象，再写后复读；0写或缺少前置不通过", () => {
  const names = ["whoami", "project.get", "workitem.get", "workitem.comment", "workitem.comments", "workitem.get"];
  const metrics = names.map(toolName => ({ toolName, success: true }));
  expect(representativeTaskPassed(metrics)).toBe(true);
  expect(representativeTaskPassed(metrics.slice(3))).toBe(false);
  expect(representativeTaskPassed(metrics.filter(metric => metric.toolName !== "workitem.comment"))).toBe(false);
  expect(representativeTaskPassed(metrics.slice(0, -1))).toBe(false);
});

it("使用Codex支持的普通键路径，未知路径不能留下继承MCP", () => {
  expect(codexDisableOverrides(["feronavi", "quoted", "inline-server"])).toEqual(["-c", "mcp_servers.quoted.enabled=false", "-c", "mcp_servers.inline-server.enabled=false"]);
  expect(() => codexDisableOverrides(["quoted.server"])).toThrow("CODEX_CONFIG_NAME_UNSUPPORTED");
});

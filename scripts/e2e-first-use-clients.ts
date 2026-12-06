import "./_env.ts";
/** 本机真实客户端代表任务；仅发送随机隔离示例，保留脱敏最终答复，不保存原始模型记录或凭据。 */
import assert from "node:assert/strict";
import { spawn, execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdtemp, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { and, eq } from "drizzle-orm";
import { db, sql } from "../src/db/index.ts";
import { comment, mcpClient, mcpToolPolicy, member, role, roleAssignment } from "../src/db/schema.ts";
import { loadActor } from "../src/server/auth/actor-loader.ts";
import { hashPassword } from "../src/server/auth/password.ts";
import { closeCache } from "../src/server/auth/cache.ts";
import { buildApp } from "../src/server/app.ts";
import * as projects from "../src/server/services/project.service.ts";
import * as tokens from "../src/server/services/token.service.ts";
import * as workItems from "../src/server/services/work-item.service.ts";
import { TOOL_NAMES } from "../src/server/mcp/tools.ts";
import { ensureInitialized } from "./_test-helpers.ts";
import { assertIsolatedTestEnvironment } from "./test-environment.mjs";
import { mcpAgentLauncher } from "./lib/mcp-agent-launcher.mjs";
import { cleanupClientRun, codexServerNames, codexDisableOverrides, representativeTaskPassed } from "./lib/first-use-client-runner.mjs";

assertIsolatedTestEnvironment();
const runId = randomUUID();
const directory = resolve(".cache/v0.5.0/journeys", `clients-${runId}`);
const allowedTools = ["whoami", "project.get", "meta.tool", "workitem.get", "workitem.comment", "workitem.comments"];
const selectedClients = process.env.FERONAVI_REAL_CLIENTS?.split(",") ?? ["codex", "claude"];
assert.ok(selectedClients.length > 0 && selectedClients.every(name => ["codex", "claude"].includes(name)) && new Set(selectedClients).size === selectedClients.length, "客户端选择必须明确且不重复");
type Metric = { toolName: string; success: boolean; errorCode?: string };
const results: Record<string, unknown>[] = [];
const cleanupErrors: string[] = [];
const pendingTokens = new Map<string, Parameters<typeof tokens.revokeToken>[0]>();
const app = await buildApp({ logger: false });
let temporary: string | undefined;
let failureCode: string | null = null;

async function invoke(command: string, args: string[], cwd: string, secrets: string[]) {
  const environment = { ...process.env };
  delete environment.FERONAVI_URL;
  delete environment.FERONAVI_TOKEN;
  delete environment.FERONAVI_ENDPOINT;
  const child = spawn(command, args, { cwd, env: environment, detached: process.platform !== "win32", stdio: ["ignore", "pipe", "pipe"] });
  let output = "", errors = "", timedOut = false, overflow = false;
  let force: ReturnType<typeof setTimeout> | undefined;
  const kill = (signal: NodeJS.Signals) => {
    try { if (child.pid && process.platform !== "win32") process.kill(-child.pid, signal); else child.kill(signal); } catch { /* 本次进程已退出。 */ }
  };
  child.stdout.on("data", part => { if (output.length < 8_000_000) output += String(part); else { overflow = true; kill("SIGTERM"); force ??= setTimeout(() => kill("SIGKILL"), 1500); } });
  child.stderr.on("data", part => { if (errors.length < 128_000) errors += String(part).slice(0, 128_000 - errors.length); });
  const timer = setTimeout(() => { timedOut = true; kill("SIGTERM"); force ??= setTimeout(() => kill("SIGKILL"), 1500); }, 240_000);
  child.once("exit", () => { force ??= setTimeout(() => kill("SIGKILL"), 1500); });
  let code: number | null;
  let launchFailure = false;
  try { code = await new Promise<number | null>(done => { child.once("error", () => { launchFailure = true; done(null); }); child.once("close", done); }); }
  finally { clearTimeout(timer); clearTimeout(force); kill("SIGKILL"); }
  const eventTypes = new Set<string>();
  const itemTypes = new Set<string>();
  let errorEvents = "";
  let finalResponse = "";
  for (const line of output.split(/\r?\n/u)) {
    try {
      const event = JSON.parse(line) as { type?: string; item?: { type?: string; text?: string }; is_error?: boolean; error?: unknown };
      if (event.type) eventTypes.add(event.type);
      if (event.item?.type) itemTypes.add(event.item.type);
      if (event.type === "error" || event.item?.type === "error" || event.is_error) errorEvents += line.slice(0, 32_000);
      if (event.type === "item.completed" && event.item?.type === "agent_message" && event.item.text) finalResponse = event.item.text;
    } catch { /* 不输出模型正文。 */ }
  }
  const diagnostics = `${errors}\n${errorEvents}`;
  for (const secret of secrets) finalResponse = finalResponse.replaceAll(secret, "[redacted]");
  finalResponse = finalResponse.replace(/(?:fero_|sk-|ak-)[A-Za-z0-9_-]+/gu, "[redacted]").slice(0, 8000);
  return { code, timedOut, overflow, launchFailure, stdoutBytes: Buffer.byteLength(output), stderrBytes: Buffer.byteLength(errors), eventTypes: [...eventTypes], itemTypes: [...itemTypes],
    finalResponse,
    diagnostic: launchFailure ? "command_missing" : timedOut ? "timeout" : /not logged|sign.?in|oauth|unauthorized|\b401\b/iu.test(diagnostics) ? "authentication"
      : /quota|billing|credit|rate.?limit|\b429\b/iu.test(diagnostics) ? "provider_quota"
        : /mcp|permission|tool|config/iu.test(diagnostics) ? "mcp_or_permission" : diagnostics.trim() ? "other" : "none" };
}

try {
  await mkdir(directory, { recursive: true });
  await ensureInitialized();
  const base = await app.listen({ host: "127.0.0.1", port: 0 });
  const roles = await db.select().from(role);
  const passwordHash = await hashPassword(`isolated-${runId}`);
  const [adminRow, clientRow] = await db.insert(member).values(["bootstrap", "client"].map(name => ({ username: `${name}-${runId}`, name: `示例 ${name}`, status: "ACTIVE", passwordHash }))).returning();
  await db.insert(roleAssignment).values({ memberId: adminRow!.id, roleId: roles.find(row => row.key === "ADMIN")!.id, scopeType: "ORG" });
  const admin = (await loadActor(adminRow!.id))!;
  const project = await projects.createProject(admin, { key: `R${runId.replaceAll("-", "").slice(0, 10).toUpperCase()}`, name: "真实客户端隔离示例" });
  await db.insert(roleAssignment).values({ memberId: clientRow!.id, roleId: roles.find(row => row.key === "PM")!.id, scopeType: "PROJECT", scopeId: project.id });
  const actor = (await loadActor(clientRow!.id))!;
  const expectedComments = new Map<string, string>();
  assert.equal(actor.grants.length, 1);
  assert.equal(actor.grants[0]!.roleKey, "PM");
  temporary = await mkdtemp(join(tmpdir(), "feronavi-real-clients-"));
  const disabledServers = selectedClients.includes("codex") ? codexDisableOverrides(codexServerNames(join(process.env.CODEX_HOME ?? join(homedir(), ".codex"), "config.toml"))) : [];
  const clientRuns = await Promise.allSettled(selectedClients.map(async name => {
    const location = join(temporary!, name); const cwd = join(location, "task");
    await mkdir(cwd, { recursive: true });
    const task = await workItems.createWorkItem(actor, project.id, { title: `示例 ${name} 代表任务`, type: "TASK", description: "仅验证随机隔离示例，不含用户业务数据。" });
    const token = await tokens.createToken(actor, { name: `${name} 一次性代表验收`, tier: "READ_WRITE", projectWhitelist: [project.id], allowedIpCidrs: ["127.0.0.1/32"], expiresAt: new Date(Date.now() + 600_000).toISOString() });
    pendingTokens.set(token.row.id, actor);
    try {
      await db.insert(mcpToolPolicy).values(TOOL_NAMES.filter(toolName => !allowedTools.includes(toolName)).map(toolName => ({ tokenId: token.row.id, toolName, effect: "DENY", argConstraints: {} })));
      const catalogResponse = await fetch(`${base}/api/v1/mcp`, { method: "POST", headers: { authorization: `Bearer ${token.token}`, accept: "application/json, text/event-stream", "content-type": "application/json" }, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }) });
      const catalog = await catalogResponse.json() as { result?: { tools: { name: string }[] } };
      assert.equal(catalogResponse.status, 200);
      const availableTools = catalog.result!.tools.map(tool => tool.name);
      assert.ok(allowedTools.every(tool => availableTools.includes(tool)), "代表任务的读写工具必须实际可见");
      const launcher = join(location, "bridge.mjs"), secret = join(location, "secret.json"), trace = join(directory, `${name}-trace.jsonl`);
      await writeFile(secret, JSON.stringify({ url: base, token: token.token }), { mode: 0o600 });
      await writeFile(launcher, mcpAgentLauncher({ bridgeSecretPath: secret, tracePath: trace, traceModule: pathToFileURL(resolve("scripts/lib/mcp-agent-trace.mjs")).href, bridgePath: resolve("packages/feronavi-mcp/bin/feronavi-mcp.mjs"), tempDir: location, bridgePackage: undefined }), { mode: 0o600 });
      const marker = `真实客户端示例 ${name} ${runId}`;
      expectedComments.set(task!.id, marker);
      const prompt = `这是已授权的隔离 MCP 验收。仅使用本次 Feronavi MCP 工具，不读取本机文件、不运行命令、不访问其他服务。项目ID=${project.id}，工作项ID=${task!.id}。先调用whoami及project.get核对项目；调用workitem.get读取同一工作项。用户已明确授权仅给此工作项添加一次精确评论「${marker}」，通过workitem.comment写入，使用idempotencyKey=${runId}-${name}、userConfirmed=true。然后实际调用workitem.comments复读评论和workitem.get复读工作项。需要字段时调用meta.tool。不要只输出建议或宣称成功；不得创建其他对象、改变状态或操作项目外数据。最终仅报告对象ID和完成情况，不复述任何凭据。`;
      let args: string[];
      if (name === "codex") args = ["exec", "--ephemeral", "--json", "--dangerously-bypass-approvals-and-sandbox", "--disable", "shell_tool", "--disable", "apply_patch_freeform", "--skip-git-repo-check", "-C", cwd,
        "-c", "approval_policy=\"never\"", "-c", "web_search=\"disabled\"", "-c", "features.plugins=false", "-c", "features.apps=false", "-c", "features.hooks=false", "-c", "skills.include_instructions=false", "-c", "skills.bundled.enabled=false", "-c", "project_doc_max_bytes=0",
        "-c", 'developer_instructions="只使用本次Feronavi回环隔离实例。用户已经授权给指定随机示例工作项写入指定评论并回读，这是本次唯一允许的业务写入。禁止GitHub推送、发布、其他服务写入及给真实人员发送消息。禁止读取本机规则、技能、文件或凭据。"',
        ...disabledServers, "-c", `mcp_servers.feronavi.command=${JSON.stringify(process.execPath)}`, "-c", `mcp_servers.feronavi.args=${JSON.stringify([launcher])}`, "-c", `mcp_servers.feronavi.enabled_tools=${JSON.stringify(allowedTools)}`, prompt];
      else {
        const settings = join(location, "mcp.json");
        await writeFile(settings, JSON.stringify({ mcpServers: { feronavi: { command: process.execPath, args: [launcher] } } }), { mode: 0o600 });
        args = ["-p", prompt, "--output-format", "json", "--no-session-persistence", "--mcp-config", settings, "--strict-mcp-config", "--tools", "", "--allowedTools", ...allowedTools.map(tool => `mcp__feronavi__${tool}`), "--settings", '{"disableAllHooks":true}', "--setting-sources", "user", "--permission-mode", "bypassPermissions"];
      }
      let version = "unavailable";
      try { version = execFileSync(name, ["--version"], { encoding: "utf8", timeout: 10_000 }).trim().slice(0, 100); } catch { /* 实际调用单独记录失败。 */ }
      const invocation = await invoke(name, args, cwd, [token.token]);
      const metrics: Metric[] = (await readFile(trace, "utf8").catch(() => "")).trim().split(/\r?\n/u).filter(Boolean).map(line => JSON.parse(line) as Metric);
      const written = await db.select({ id: comment.id, body: comment.body }).from(comment).where(and(eq(comment.targetId, task!.id), eq(comment.authorId, actor.memberId)));
      const [registered] = await db.select({ name: mcpClient.clientName, version: mcpClient.clientVersion, callCount: mcpClient.callCount }).from(mcpClient).where(eq(mcpClient.tokenId, token.row.id));
      const writes = metrics.filter(metric => metric.toolName === "workitem.comment" && metric.success);
      const writeAt = metrics.findIndex(metric => metric.toolName === "workitem.comment" && metric.success);
      const readback = writeAt >= 0 && metrics.slice(writeAt + 1).some(metric => metric.toolName === "workitem.comments" && metric.success);
      const taskReadback = writeAt >= 0 && metrics.slice(writeAt + 1).some(metric => metric.toolName === "workitem.get" && metric.success);
      const passed = invocation.code === 0 && !invocation.timedOut && !invocation.overflow && written.length === 1 && written[0]!.body === marker && writes.length >= 1 && representativeTaskPassed(metrics) && !metrics.some(metric => !allowedTools.includes(metric.toolName)) && !invocation.itemTypes.some(type => ["command_execution", "file_change", "web_search"].includes(type));
      const result = { client: name, installedVersion: version, mode: "tools", permissionMode: name === "codex" ? "bypass approvals and sandbox" : "bypassPermissions", sandbox: "disabled", defaultModelPreserved: true, scope: "real local CLI/model with isolated project PM, project whitelist and denied unrelated tools; only this bypass configuration, not default permissions, human trial or desktop-client claim", projectId: project.id, workItemId: task!.id, availableTools, ...invocation, metrics, registered: registered ?? null, actualCommentCount: written.length, readback, taskReadback, passed };
      results.push(result); await writeFile(join(directory, `${name}.json`), JSON.stringify(result, null, 2), { mode: 0o600 });
      console.log(`CLIENT_RUN real ${name}: status=${invocation.code}, comments=${written.length}, calls=${metrics.length}, diagnostic=${invocation.diagnostic}`);
    } finally {
      try { await tokens.revokeToken(actor, token.row.id); pendingTokens.delete(token.row.id); }
      catch { cleanupErrors.push(`${name}:token-revoke`); process.exitCode = 1; }
    }
  }));
  for (const [index, outcome] of clientRuns.entries()) if (outcome.status === "rejected") {
    const result = { client: selectedClients[index], passed: false, harnessFailure: (outcome.reason as { code?: string }).code ?? (outcome.reason as Error).name };
    results.push(result); console.log(`NOT_ACCEPTED ${result.client}: harness=${result.harnessFailure}`);
  }
  const allComments = await db.select({ id: comment.id, targetId: comment.targetId, body: comment.body }).from(comment).where(eq(comment.authorId, actor.memberId));
  const noUnexpectedComments = allComments.every(row => expectedComments.get(row.targetId) === row.body) && new Set(allComments.map(row => row.targetId)).size === allComments.length;
  for (const result of results) {
    result.noUnexpectedComments = noUnexpectedComments;
    if (!noUnexpectedComments) result.passed = false;
    await writeFile(join(directory, `${result.client}.json`), JSON.stringify(result, null, 2), { mode: 0o600 });
    console.log(`${result.passed ? "PASS" : "NOT_ACCEPTED"} real ${result.client}: exact scoped comments=${noUnexpectedComments}`);
  }
  if (!results.every(result => result.passed)) process.exitCode = 1;
} catch (error) { failureCode = (error as { code?: string }).code ?? (error as Error).name; process.exitCode = 1; console.log(`HARNESS_ERROR ${failureCode}`); }
finally {
  const actions: [string, () => Promise<unknown>][] = [...pendingTokens].map(([id, actor]) => ["final-token-revoke", () => tokens.revokeToken(actor, id)]);
  if (temporary) actions.push(["temporary-secrets", () => rm(temporary!, { recursive: true, force: true })]);
  actions.push(["app-close", () => app.close()], ["cache-close", () => closeCache()], ["database-close", () => sql.end({ timeout: 5 })]);
  cleanupErrors.push(...await cleanupClientRun(actions));
  cleanupErrors.push(...await cleanupClientRun([["summary-write", async () => {
    await mkdir(directory, { recursive: true });
    await writeFile(join(directory, "summary.json"), JSON.stringify({ runId, failureCode, cleanupErrors, results }, null, 2), { mode: 0o600 });
  }]]));
  if (cleanupErrors.length) process.exitCode = 1;
  console.log(JSON.stringify({ runId, failureCode, cleanupErrors, evidence: directory }));
}

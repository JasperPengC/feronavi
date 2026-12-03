/** Real v0.3.0 source -> additive migration -> v0.3.0 rollback, only in a disposable database. */
import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { mkdir, readFile, symlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { createIsolatedDatabase, repositoryRoot, runNode, availablePort } from "../tests/support/isolated-database.ts";
import { stopServer } from "../tests/support/isolated-app.ts";

const fixture = await createIsolatedDatabase();
const oldRoot = join(fixture.directory, "v030"), fixtureFile = join(fixture.directory, "legacy-fixture.json");
let server: ReturnType<typeof spawn> | undefined;
const checks: string[] = [];
try {
  await mkdir(oldRoot);
  const archive = join(fixture.directory, "v030.tar");
  await writeFile(archive, execFileSync("git", ["archive", "v0.3.0"], { cwd: repositoryRoot, maxBuffer: 32 * 1024 * 1024 }));
  execFileSync("tar", ["-xf", archive, "-C", oldRoot]);
  await symlink(join(repositoryRoot, "node_modules"), join(oldRoot, "node_modules"), "dir");
  const oldEnv = { ...fixture.env, MIGRATIONS_DIR: join(oldRoot, "drizzle") };
  await runNode([join(oldRoot, "scripts/prepare-test-database.ts")], oldEnv, 120000);
  await runNode([join(oldRoot, "scripts/prepare-browser-test.ts")], oldEnv, 120000);
  const legacyScript = join(oldRoot, "legacy-fixture.mjs");
  await writeFile(legacyScript, `
import {eq} from 'drizzle-orm';
import {writeFile} from 'node:fs/promises';
import {db,sql} from './src/db/index.ts';
import './src/server/application/capabilities/tools.ts';
import {member} from './src/db/schema.ts';
import {loadActor} from './src/server/auth/actor-loader.ts';
import {createProject} from './src/server/services/project.service.ts';
import {createConversation} from './src/server/services/rag-conversation.service.ts';
import {assistantRegistry,proposeAssistantAction} from './src/server/services/assistant-tools.ts';
import * as messages from './src/server/repos/rag-conversation.repo.ts';
const [person]=await db.select().from(member).where(eq(member.username,'demo'));
const actor=await loadActor(person.id), project=await createProject(actor,{key:'UPCODE',name:'真实旧版升级'});
const conversation=await createConversation(actor,{projectId:project.id});
const tool=(await assistantRegistry()).find(tool=>tool.name==='workitem.create');
const action=await proposeAssistantAction({actor,projectIds:[project.id],check:async()=>{}},tool,{projectId:project.id,type:'TASK',title:'旧版待确认保留'});
const requestId=crypto.randomUUID();
await messages.insertMessage({conversationId:conversation.id,requestId,question:'旧建议',status:'completed',reply:{ok:true,answer:'旧版待确认',citations:[],mode:'none',scope:{projectIds:[project.id],projectCount:1},actions:[action]}});
await writeFile(process.env.FIXTURE_FILE,JSON.stringify({memberId:person.id,projectId:project.id,conversationId:conversation.id,requestId,actionId:action.id}));
await sql.end();
`);
  await runNode([legacyScript], { ...oldEnv, FIXTURE_FILE: fixtureFile }, 120000);
  const legacy = JSON.parse(await readFile(fixtureFile, "utf8"));
  const oldOut = join(oldRoot, "dist-server");
  await runNode([join(oldRoot, "scripts/build-server.mjs"), "--outDir", oldOut], oldEnv, 120000);
  checks.push("真实v0.3.0源代码创建旧库和待确认操作");
  await runNode(["src/db/migrate-cli.ts"], { ...fixture.env, MIGRATIONS_DIR: join(repositoryRoot, "drizzle") }, 120000);
  // The child has isolated environment before importing database modules. Keep
  // this generated fixture inside the disposable directory, with absolute imports.
  const modernFile = join(fixture.directory, "modern-fixture.mjs");
  const moduleUrl = (path: string) => JSON.stringify(new URL(path, `file://${repositoryRoot}/`).href);
  await writeFile(modernFile, `
import assert from 'node:assert/strict';import {readFile,writeFile} from 'node:fs/promises';
import {eq} from ${moduleUrl("node_modules/drizzle-orm/index.js")};
import {db,sql} from ${moduleUrl("src/db/index.ts")};
import ${moduleUrl("src/server/application/capabilities/tools.ts")};
import {ragConversation} from ${moduleUrl("src/db/schema.ts")};
import {loadActor} from ${moduleUrl("src/server/auth/actor-loader.ts")};
import {assistantRegistry} from ${moduleUrl("src/server/services/assistant-tools.ts")};
import {assistantCodeAccess} from ${moduleUrl("src/server/services/code-mode-access.ts")};
import {AssistantCodeTools} from ${moduleUrl("src/server/services/assistant-code-mode.ts")};
import * as messages from ${moduleUrl("src/server/repos/rag-conversation.repo.ts")};
import {validateAssistantExecutions,invalidateGeneration,getPlan} from ${moduleUrl("src/server/repos/code-mode.repo.ts")};
const old=JSON.parse(await readFile(process.env.FIXTURE_FILE,'utf8'));
const [conversation]=await db.select().from(ragConversation).where(eq(ragConversation.id,old.conversationId));assert.equal(conversation.toolMode,'tools');
const actor=await loadActor(old.memberId),requestId=crypto.randomUUID();
const message=await messages.insertMessage({conversationId:old.conversationId,requestId,question:'新计划'});
const access=await assistantCodeAccess({actor,projectIds:[old.projectId],check:async()=>{}},{namespace:old.conversationId,tools:await assistantRegistry()});
const tools=new AssistantCodeTools(access,{persistent:true,namespace:old.conversationId+':'+requestId});
await tools.invoke('code_search',{names:['workitem.create']});
const reply=await tools.invoke('code_execute',{code:'await api.propose("workitem.create",{projectId:input.projectId,type:"TASK",title:"旧程序不得执行"});return true;',input:{projectId:old.projectId}});
await db.transaction(async()=>{await validateAssistantExecutions(access.principal,tools.executions);await messages.updateMessage(message.id,{status:'completed',reply:{ok:true,answer:'新计划摘要',citations:[],mode:'none',scope:{projectIds:[old.projectId],projectCount:1},codeExecutions:tools.executions}});});
const generation=await invalidateGeneration();assert.equal((await getPlan(access.principal,reply.plan.planId)).plan.status,'expired');
await writeFile(process.env.MODERN_FILE,JSON.stringify({requestId,planId:reply.plan.planId,stepId:reply.plan.preview[0].stepId,generation}));await sql.end();
`);
  const modernOutput = join(fixture.directory, "modern.json");
  await runNode([modernFile], { ...fixture.env, FIXTURE_FILE: fixtureFile, MODERN_FILE: modernOutput }, 120000);
  const modern = JSON.parse(await readFile(modernOutput, "utf8"));
  checks.push("增量升级保留旧会话tools模式，独立保存新计划并换代失效");
  const port = await availablePort(), base = `http://127.0.0.1:${port}`;
  let logs = "";
  server = spawn(process.execPath, [join(oldOut, "server/server.js")], { cwd: oldRoot, env: { ...oldEnv, MIGRATE_ON_START: "0", HOST: "127.0.0.1", PORT: String(port) }, stdio: ["ignore", "pipe", "pipe"] });
  server.stdout?.on("data", value => { logs = (logs + value).slice(-3000); });
  server.stderr?.on("data", value => { logs = (logs + value).slice(-3000); });
  let login: Response | undefined;
  for (let attempt = 0; attempt < 60; attempt++) {
    assert.equal(server.exitCode, null, `旧版回退启动失败：${logs}`);
    try { login = await fetch(`${base}/api/v1/auth/login`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ username: "demo", password: "demo-password-12345" }) }); if (login.ok) break; } catch { /* Wait for old runtime. */ }
    await new Promise(resolve => setTimeout(resolve, 500));
  }
  assert.equal(login?.status, 200);
  const session = await login!.json();
  const headers = { cookie: login!.headers.getSetCookie().map(value => value.split(";")[0]).join("; "), "content-type": "application/json", "x-csrf-token": decodeURIComponent(session.csrfToken) };
  const oldDecision = await fetch(`${base}/api/v1/rag/conversations/${legacy.conversationId}/requests/${legacy.requestId}/actions/${legacy.actionId}`, { method: "POST", headers, body: JSON.stringify({ decision: "confirm" }) });
  assert.equal(oldDecision.status, 200);
  const prohibited = await fetch(`${base}/api/v1/rag/conversations/${legacy.conversationId}/requests/${modern.requestId}/actions/${modern.stepId}`, { method: "POST", headers, body: JSON.stringify({ decision: "confirm" }) });
  const prohibitedBody = await prohibited.json();
  assert.equal(prohibitedBody.code, "NOT_FOUND");
  assert.ok([403, 404].includes(prohibited.status), `旧确认拒绝状态=${prohibited.status}`);
  const codeEndpoint = await fetch(`${base}/api/v1/mcp/code`, { method: "POST", headers, body: "{}" });
  assert.equal(codeEndpoint.status, 404);
  const pg = (await import("postgres")).default(fixture.url, { max: 1 });
  try {
    const rows = await pg`select title from work_item where project_id=${legacy.projectId}::uuid order by title`;
    assert.deepEqual(rows.map(row => row.title), ["旧版待确认保留"]);
    assert.equal((await pg`select status from code_plan where id=${modern.planId}::uuid`)[0]!.status, "expired");
    assert.equal((await pg`select status from code_step where id=${modern.stepId}::uuid`)[0]!.status, "pending");
    assert.ok((await pg`select to_regclass('code_plan') as table_name`)[0]!.table_name);
  } finally { await pg.end(); }
  checks.push("旧版真实服务在新增表列上运行、原建议可确认、新计划与Code入口无法执行、新数据原样保留");
  console.log(`PASS 0.3.0源码升级与真实服务回退：${checks.length}组验收`);
} finally {
  await stopServer(server);
  await mkdir(".cache/code-mode-20261127", { recursive: true });
  await writeFile(".cache/code-mode-20261127/upgrade-report.json", JSON.stringify({ checks, rollbackMigrationSetting: "MIGRATE_ON_START=0; preserve additive schema and ledger", source: "local v0.3.0 Git tag", dependencyRuntime: "existing locked dependency tree; no host reinstall" }, null, 2));
  await fixture.cleanup();
}

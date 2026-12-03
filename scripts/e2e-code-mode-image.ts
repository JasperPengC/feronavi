/** Exercise the local Linux app/worker image and packed npm bridge on a disposable database. */
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { readFile, writeFile, mkdir } from "node:fs/promises";
import { join, resolve } from "node:path";
import { createIsolatedDatabase, prepareDatabase, availablePort, runNode } from "../tests/support/isolated-database.ts";

const image = process.env.CODE_MODE_TEST_IMAGE ?? "feronavi-code-mode:local";
const fixture = await createIsolatedDatabase();
const prefix = fixture.name.replace("feronavi_test_", "feronavi-code-");
const names = [`${prefix}-app`, `${prefix}-worker`], volume = `${prefix}-data`;
const out = resolve(process.env.CODE_MODE_IMAGE_OUT ?? ".cache/code-mode-20261127/image");
const checks: string[] = [];
async function command(args: string[], timeout = 120_000) {
  return new Promise<string>((resolveRun, reject) => {
    const child = spawn("docker", args, { stdio: ["ignore", "pipe", "pipe"] });
    let stdout = "", stderr = "";
    const timer = setTimeout(() => child.kill("SIGKILL"), timeout);
    child.stdout.on("data", chunk => { stdout = (stdout + chunk).slice(-32_000); });
    child.stderr.on("data", chunk => { stderr = (stderr + chunk).slice(-32_000); });
    child.once("error", reject);
    child.once("close", code => { clearTimeout(timer); if (code === 0) resolveRun(stdout); else reject(new Error(`本地镜像命令失败(${code})：${args[0]}；${stderr.slice(-2000)}`)); });
  });
}
async function waitFor(url: string) {
  for (let attempt = 0; attempt < 120; attempt++) {
    try { const reply = await fetch(url, { signal: AbortSignal.timeout(1000) }); if (reply.ok) return await reply.json(); } catch { /* Wait for local runtime. */ }
    await new Promise(resolveWait => setTimeout(resolveWait, 500));
  }
  throw new Error("本地镜像未在就绪期限内响应");
}
await mkdir(out, { recursive: true });
let imageId: string | undefined;
try {
  const [inspected] = JSON.parse(await command(["image", "inspect", image]));
  assert.equal(inspected.Os, "linux"); assert.equal(inspected.Architecture, "amd64"); imageId = inspected.Id;
  // Inventory the actual runtime, including Linux-only optional binaries.
  // Host production lists cannot prove what is distributed in this image.
  const noticeAudit = JSON.parse(await command(["run", "--rm", "--entrypoint", "node", image, "--input-type=module", "-e", `
import fs from 'node:fs/promises';
const notice=await fs.readFile('dist/THIRD_PARTY_NOTICES.txt','utf8'),inventory=notice.slice(0,notice.indexOf('\\n========================================================================'));
const packages=new Set();
async function readPackage(path){try{const meta=JSON.parse(await fs.readFile(path+'/package.json','utf8'));if(meta.name&&meta.version)packages.add(meta.name+'@'+meta.version);}catch(error){if(error.code!=='ENOENT')throw error;}}
for(const entry of await fs.readdir('node_modules/.pnpm',{withFileTypes:true})){if(!entry.isDirectory()||entry.name==='node_modules')continue;const base='node_modules/.pnpm/'+entry.name+'/node_modules';for(const name of await fs.readdir(base)){if(name.startsWith('@'))for(const child of await fs.readdir(base+'/'+name))await readPackage(base+'/'+name+'/'+child);else await readPackage(base+'/'+name);}}
console.log(JSON.stringify({packages:packages.size,noticeMissing:[...packages].filter(id=>!inventory.includes(id+': '))}));
` ]));
  await writeFile(join(out, "production-notices.json"), JSON.stringify(noticeAudit, null, 2));
  assert.ok(noticeAudit.packages > 0); assert.deepEqual(noticeAudit.noticeMissing, [], "镜像内生产依赖必须全部进入分发声明");
  await prepareDatabase(fixture);
  await runNode(["scripts/prepare-browser-test.ts"], fixture.env);
  const appPort = await availablePort(), workerPort = await availablePort();
  const url = new URL(fixture.url);
  if (["127.0.0.1", "localhost", "::1", "[::1]"].includes(url.hostname)) url.hostname = "host.docker.internal";
  const envFile = join(fixture.directory, "image.env");
  const imageEnv = { ...fixture.env, DATABASE_URL: url.href, DATA_DIR: "/data", ATTACHMENT_DIR: "/data/attachments",
    HOST: "0.0.0.0", PORT: "3000", NODE_ENV: "test", MIGRATE_ON_START: "1", MIGRATIONS_DIR: "/app/drizzle", CODE_RECOVERY_INTERVAL_MS: "0" };
  const keys = ["DATABASE_URL", "DATA_DIR", "ATTACHMENT_DIR", "HOST", "PORT", "NODE_ENV", "MIGRATE_ON_START", "MIGRATIONS_DIR", "REDIS_URL", "CODE_RECOVERY_INTERVAL_MS",
    "JOB_WORKER_INTERVAL_MS", "SNAPSHOT_INTERVAL_MS", "INTEGRATION_SYNC_INTERVAL_MS", "WEBHOOK_RETRY_INTERVAL_MS", "AUTOMATION_SCHEDULE_INTERVAL_MS", "SLA_SCAN_INTERVAL_MS", "RETENTION_SWEEP_INTERVAL_MS", "IPGEO_UPDATE_INTERVAL_MS", "UPDATE_CHECK_INTERVAL_MS"];
  await writeFile(envFile, keys.map(key => `${key}=${imageEnv[key as keyof typeof imageEnv] ?? ""}`).join("\n"), { mode: 0o600 });
  await command(["volume", "create", volume]);
  await command(["run", "-d", "--name", names[0]!, "--env-file", envFile, "-p", `127.0.0.1:${appPort}:3000`, "-v", `${volume}:/data`, image]);
  await command(["run", "-d", "--name", names[1]!, "--env-file", envFile, "-e", "JOB_WORKER_INTERVAL_MS=1000", "-p", `127.0.0.1:${workerPort}:3001`, "-v", `${volume}:/data`, image, "node", "dist-server/server/worker.js"]);
  const base = `http://127.0.0.1:${appPort}`;
  const health = await waitFor(`${base}/health`); assert.equal(health.database, "ok");
  const worker = await waitFor(`http://127.0.0.1:${workerPort}/health`); assert.equal(worker.service, "worker");
  checks.push("Linux amd64正式app和worker入口就绪，共用隔离库和一次性数据卷");
  const environment = { ...fixture.env, BASE: base, FERONAVI_TEST_BASE_URL: base, MCP_PACKAGE_OUT: join(out, "npm"), CODE_MODE_UI_OUT: join(out, "ui"), A11Y_USERNAME: "demo", A11Y_PASSWORD: "demo-password-12345" };
  const packageResult = await runNode(["scripts/verify-mcp-package.mjs"], environment, 240_000);
  await writeFile(join(out, "npm.log"), packageResult.stdout + packageResult.stderr);
  const packageReport = JSON.parse(await readFile(join(out, "npm/report.json"), "utf8"));
  assert.equal(packageReport.failure, null); assert.ok(packageReport.checks.every((check: { pass: boolean }) => check.pass));
  checks.push("真实tgz仓库外npx安装，tools/code SDK读写流转、重复提交、资源读取与吊销");
  const ui = await runNode(["scripts/accept-code-mode.mjs"], environment, 240_000);
  await writeFile(join(out, "assistant-ui.log"), ui.stdout + ui.stderr);
  checks.push("镜像服务真实Cookie计划确认、CSRF、中英主题与移动模拟、回执刷新");
  const runtime = await command(["exec", names[0]!, "node", "--input-type=module", "-e", `
import assert from 'node:assert/strict';
import {createCodeQuickJsModule} from './dist-server/server/application/code-mode/sandbox-runtime.js';
import {runCodeSandbox} from './dist-server/server/application/code-mode/sandbox.js';
const module=await createCodeQuickJsModule(),memory=module.getWasmMemory();memory.grow(768);assert.throws(()=>memory.grow(1),RangeError);
const result=await runCodeSandbox({code:'const rows=await api.call("fixture",{});return rows.filter(row=>row.active).length;',input:null,call:async()=>[{active:true},{active:false}],propose:async()=>{throw Error('unexpected')}});assert.equal(result.result,1);
console.log(JSON.stringify({platform:process.platform,architecture:process.arch,compiledWorker:true,asyncBridge:true,wasmMaximumBytes:memory.buffer.byteLength}));
`]);
  await writeFile(join(out, "runtime.json"), runtime);
  checks.push("生产依赖中QuickJS资产解析、编译Worker异步桥、WASM 64MiB硬上限");
  console.log(`PASS 本地Linux镜像与npm/内置助手联调：${checks.length}组验收`);
} finally {
  for (const name of names) {
    await writeFile(join(out, `${name.endsWith("-worker") ? "worker" : "app"}.log`), await command(["logs", "--tail", "160", name]).catch(() => "未启动"));
    await command(["rm", "-f", name]).catch(() => {});
  }
  await command(["volume", "rm", volume]).catch(() => {});
  await writeFile(join(out, "report.json"), JSON.stringify({ image, imageId, platform: "linux/amd64", checks, passed: checks.length === 4, temporaryResourcesOnly: true }, null, 2));
  await fixture.cleanup();
}

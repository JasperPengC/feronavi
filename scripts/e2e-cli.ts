import "./_env.ts";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { writeFile, mkdtemp, rm } from "node:fs/promises";
import { join } from "node:path";
import { PassThrough, Writable } from "node:stream";
import { setTimeout as delay } from "node:timers/promises";
import { pathToFileURL } from "node:url";
import { eq } from "drizzle-orm";
import { db, sql } from "../src/db/index.ts";
import { member, role, roleAssignment, workItem } from "../src/db/schema.ts";
import { loadActor } from "../src/server/auth/actor-loader.ts";
import { createProject } from "../src/server/services/project.service.ts";
import {
  createToken,
  revokeToken,
} from "../src/server/services/token.service.ts";
import { createPlan } from "../src/server/services/planning.service.ts";
import { createPage } from "../src/server/services/wiki.service.ts";
import {
  createWorkItem,
  getWorkItem,
} from "../src/server/services/work-item.service.ts";
import { buildApp } from "../src/server/app.ts";
import { ensureInitialized } from "./_test-helpers.ts";
import { repositoryRoot } from "../tests/support/isolated-database.ts";

type Outcome = { code: number; stdout: string; stderr: string };
const directory = await mkdtemp(
  join(
    process.env.FERONAVI_TEST_DIRECTORY ?? join(repositoryRoot, ".cache"),
    "cli-e2e-",
  ),
);
const app = await buildApp({ logger: false });
let baseURL = "";
let token = "";
const env = () => ({
  ...process.env,
  FERONAVI_URL: baseURL,
  FERONAVI_TOKEN: token,
  FERONAVI_CONFIG: join(directory, "config.json"),
});
const binary =
  process.env.FERONAVI_CLI_TEST_BIN ??
  join(repositoryRoot, "packages/feronavi-cli/bin/feronavi.mjs");
function cli(args: string[], credential = token): Promise<Outcome> {
  return new Promise((resolveRun, reject) => {
    const child = spawn(process.execPath, [binary, ...args, "--json"], {
      cwd: repositoryRoot,
      env: { ...env(), FERONAVI_TOKEN: credential },
      stdio: ["ignore", "pipe", "pipe"],
    });
    let stdout = "",
      stderr = "";
    const timeout = setTimeout(() => child.kill("SIGKILL"), 60_000);
    child.stdout.on("data", (value) => {
      stdout += String(value);
    });
    child.stderr.on("data", (value) => {
      stderr += String(value);
    });
    child.once("error", (error) => {
      clearTimeout(timeout);
      reject(error);
    });
    child.once("close", (code) => {
      clearTimeout(timeout);
      resolveRun({ code: code ?? 1, stdout, stderr });
    });
  });
}
function value(outcome: Outcome, expected = 0) {
  assert.equal(outcome.code, expected, outcome.stderr);
  assert.ok(
    !outcome.stdout.includes(token) && !outcome.stderr.includes(token),
    "凭据不得出现在CLI输出",
  );
  return JSON.parse(outcome.stdout);
}
async function confirm(
  plan: { planId: string; hash: string; version: number },
  expectedTitle: string,
  answer = "yes",
) {
  // 真实终端流边界：显示完整参数之后才输入人工确认，不注入生产确认开关。
  const { run } = await import(
    new URL("../lib/cli.mjs", pathToFileURL(binary)).href
  );
  const stdin = Object.assign(new PassThrough(), { isTTY: true });
  let stdout = "",
    stderr = "",
    asked = false;
  const output = new Writable({
    write(chunk, _encoding, callback) {
      stdout += String(chunk);
      callback();
    },
  });
  const diagnostic = Object.assign(
    new Writable({
      write(chunk, _encoding, callback) {
        stderr += String(chunk);
        if (/yes/iu.test(String(chunk)) && !asked) {
          assert.ok(
            stderr.includes(expectedTitle),
            "确认之前必须展示完整计划及目标字段",
          );
          asked = true;
          queueMicrotask(() => stdin.end(`${answer}\n`));
        }
        callback();
      },
    }),
    { isTTY: true },
  );
  const code = await run(
    [
      "plan",
      "commit",
      plan.planId,
      "--hash",
      plan.hash,
      "--version",
      String(plan.version),
      "--json",
    ],
    { env: env(), stdin, stdout: output, stderr: diagnostic },
  );
  stdin.destroy();
  return { code, stdout, stderr, asked };
}
const count = async (projectId: string) =>
  (await db.select().from(workItem).where(eq(workItem.projectId, projectId)))
    .length;

try {
  await ensureInitialized();
  await app.listen({ host: "127.0.0.1", port: 0 });
  const address = app.server.address();
  assert.ok(address && typeof address !== "string");
  baseURL = `http://127.0.0.1:${address.port}`;
  const [adminRole] = await db.select().from(role).where(eq(role.key, "ADMIN"));
  const [person] = await db
    .insert(member)
    .values({
      username: `cli-${randomUUID()}`,
      name: "CLI验收",
      passwordHash: "no-login",
      status: "ACTIVE",
    })
    .returning();
  assert.ok(person && adminRole);
  await db.insert(roleAssignment).values({
    memberId: person.id,
    roleId: adminRole.id,
    scopeType: "ORG",
    scopeId: null,
  });
  const actor = (await loadActor(person.id))!;
  const project = await createProject(actor, {
    key: "CLITEST",
    name: "CLI完整流程",
  });
  const foreign = await createProject(actor, {
    key: "CLIFOREIGN",
    name: "白名单外项目",
  });
  const credential = await createToken(actor, {
    name: "CLI验收",
    tier: "READ_WRITE",
    projectWhitelist: [project.id],
  });
  token = credential.token;
  const iteration = (await createPlan(actor, project.id, "iteration", {
    name: "CLI迭代",
    startDate: "2026-12-04",
    endDate: "2026-12-18",
  }))!;
  const release = (await createPlan(actor, project.id, "release", {
    name: "0.4.1 CLI验收",
    versionTag: "v0.4.1",
  }))!;

  const workflowStarted = Date.now();
  const identity = value(await cli(["auth", "status"]));
  assert.equal(identity.data.member.id, actor.memberId);
  const projects = value(await cli(["project", "list"]));
  assert.deepEqual(
    projects.data.items.map((p: { id: string }) => p.id),
    [project.id],
  );
  console.log("PASS CLI真实认证与项目范围");

  const requestId = `cli-create-${randomUUID()}`;
  const prepared = value(
    await cli([
      "work-item",
      "create",
      "--project",
      project.id,
      "--title",
      "终端创建任务",
      "--assignee",
      "me",
      "--iteration",
      iteration.id,
      "--request-id",
      requestId,
    ]),
  );
  assert.ok(prepared.plan);
  assert.equal(await count(project.id), 0, "生成计划不能执行业务写入");
  const nonTTY = await cli([
    "plan",
    "commit",
    prepared.plan.planId,
    "--hash",
    prepared.plan.hash,
    "--version",
    String(prepared.plan.version),
  ]);
  assert.notEqual(nonTTY.code, 0, "非交互CLI不得自确认");
  assert.equal(await count(project.id), 0);
  const declined = await confirm(prepared.plan, "终端创建任务", "no");
  assert.ok(declined.asked);
  assert.notEqual(declined.code, 0);
  assert.equal(await count(project.id), 0);
  const confirmed = await confirm(prepared.plan, "终端创建任务");
  assert.ok(confirmed.asked);
  const committed = value(confirmed);
  assert.equal(committed.state.status, "succeeded");
  assert.ok(
    committed.state.steps.every(
      (step: { status: string; verification: string }) =>
        step.status === "succeeded" && step.verification === "verified",
    ),
  );
  assert.equal(await count(project.id), 1);
  const [created] = await db
    .select()
    .from(workItem)
    .where(eq(workItem.projectId, project.id));
  assert.ok(created);
  assert.equal(created.assigneeId, actor.memberId);
  assert.equal(created.iterationId, iteration.id);
  const repeated = value(await confirm(prepared.plan, "终端创建任务"));
  assert.equal(repeated.state.status, "succeeded");
  assert.equal(await count(project.id), 1, "重复已完成计划不能重复创建");
  const read = value(await cli(["work-item", "get", created.id]));
  assert.equal(read.data.workItem.title, "终端创建任务");
  const update = value(
    await cli([
      "work-item",
      "update",
      created.id,
      "--expected-version",
      String(read.data.workItem.version),
      "--title",
      "终端更新任务",
    ]),
  );
  assert.ok(update.plan);
  assert.equal((await getWorkItem(actor, created.id)).title, "终端创建任务");
  value(await confirm(update.plan, "终端更新任务"));
  const updated = value(await cli(["work-item", "get", created.id]));
  assert.equal(updated.data.workItem.title, "终端更新任务");
  assert.equal(updated.data.workItem.version, read.data.workItem.version + 1);
  const mine = value(
    await cli([
      "work-item",
      "list",
      "--project",
      project.id,
      "--assignee",
      "me",
    ]),
  );
  assert.deepEqual(
    mine.data.items.map((item: { id: string }) => item.id),
    [created.id],
  );
  console.log("PASS 终端任务创建/拒绝/确认/更新/回读与幂等闭环");

  for (let i = 0; i < 100; i++)
    await createWorkItem(actor, project.id, {
      type: "TASK",
      title: `报告任务${i + 1}`,
      iterationId: iteration.id,
    });
  const report = value(
    await cli(["iteration", "report", iteration.id, "--project", project.id]),
  );
  assert.equal(report.data.total, 101);
  assert.equal(report.data.fetched, 101);
  assert.equal(report.data.complete, true);
  assert.equal(
    report.data.byStatus.reduce(
      (sum: number, item: { count: number }) => sum + item.count,
      0,
    ),
    101,
  );
  assert.equal(
    report.data.byAssignee.find(
      (group: { assigneeId: string | null }) =>
        group.assigneeId === actor.memberId,
    )?.count,
    1,
  );
  assert.equal(
    report.data.byAssignee.find(
      (group: { assigneeId: string | null }) => group.assigneeId === null,
    )?.count,
    100,
  );
  const missingIteration = await cli([
    "iteration",
    "report",
    randomUUID(),
    "--project",
    project.id,
  ]);
  assert.notEqual(missingIteration.code, 0, "未知迭代不能伪装为成功空报告");
  console.log("PASS 脚本101项跨页迭代报告与身份分组");

  // 限额按成员统一计数，工作流边界等待窗口结束，保留原凭据且不重试业务请求。
  console.log("等待账号控制请求的一分钟窗口结束，再验收Agent流程");
  await delay(
    Math.min(60_000, Math.max(0, 61_000 - (Date.now() - workflowStarted))),
  );
  const contracts = value(
    await cli([
      "code",
      "search",
      "工作项查询和更新",
      "--names",
      "workitem.get,workitem.update",
    ]),
  );
  assert.ok(
    contracts.contracts.some(
      (contract: { name: string }) => contract.name === "workitem.update",
    ),
  );
  const source = join(directory, "agent-update.js"),
    input = join(directory, "agent-input.json");
  await writeFile(
    source,
    'const {workItem:item}=await api.call("workitem.get",{workItemId:input.id});await api.propose("workitem.update",{workItemId:item.id,expectedVersion:item.version,description:input.description});return {id:item.id,previousVersion:item.version};',
  );
  await writeFile(
    input,
    JSON.stringify({ id: created.id, description: "Agent查询后回写真实进展" }),
  );
  const agentPrepared = value(
    await cli([
      "code",
      "execute",
      "--file",
      source,
      "--input-file",
      input,
      "--request-id",
      "cli-agent-workflow",
    ]),
  );
  assert.ok(agentPrepared.plan);
  value(await confirm(agentPrepared.plan, "Agent查询后回写真实进展"));
  const agentRead = value(await cli(["work-item", "get", created.id]));
  assert.equal(agentRead.data.workItem.description, "Agent查询后回写真实进展");
  const request = value(await cli(["code", "request", "cli-agent-workflow"]));
  assert.ok(request.execution?.status);
  const cancelled = value(await cli(["code", "cancel", "cli-agent-workflow"]));
  assert.equal(typeof cancelled.accepted, "boolean");
  assert.equal(typeof cancelled.prevented, "boolean");
  const earlyRequestId = randomUUID();
  const earlyCancel = value(await cli(["code", "cancel", earlyRequestId]));
  assert.equal(earlyCancel.accepted, true);
  assert.equal(earlyCancel.prevented, false);
  assert.equal(earlyCancel.status, "cancellation_requested");
  const prevented = value(
    await cli([
      "code",
      "execute",
      "--file",
      source,
      "--input-file",
      input,
      "--request-id",
      earlyRequestId,
    ]),
    5,
  );
  assert.equal(
    prevented.execution.status,
    "cancelled",
    "早到取消应阻止随后执行",
  );
  assert.deepEqual(prevented.facts, []);
  assert.equal(prevented.plan, null);
  const missingRequest = await cli(["code", "request", randomUUID()]);
  assert.equal(missingRequest.code, 1, "不存在的请求查询应保留业务错误退出码");
  assert.equal(JSON.parse(missingRequest.stderr).error.code, "NOT_FOUND");
  assert.equal(await count(project.id), 101, "取消查询不得修改业务数据");
  console.log("PASS Agent契约发现/脚本查询/计划回写/回读闭环");

  const page = await createPage(actor, project.id, {
    title: "CLI部署说明",
    content: "CLI验收部署流程使用独立Token与完整计划确认。",
  });
  const docs = value(
    await cli(["docs", "search", "CLI验收部署", "--project", project.id]),
  );
  assert.ok(JSON.stringify(docs.data).includes(page.id));
  const doc = value(await cli(["docs", "get", page.id]));
  assert.equal(doc.data.title, "CLI部署说明");
  const gate = value(
    await cli(["release", "check", release.id, "--project", project.id]),
    5,
  );
  assert.equal(gate.data.passed, false);
  assert.ok(
    gate.data.checks.some((check: { passed: boolean }) => !check.passed),
  );
  console.log("PASS 文档关键词检索与真实发布阻塞结果");

  const stale = await cli([
    "work-item",
    "update",
    created.id,
    "--expected-version",
    "1",
    "--title",
    "不应覆盖",
  ]);
  if (stale.code === 0) {
    const p = JSON.parse(stale.stdout);
    const conflict = await confirm(p.plan, "不应覆盖");
    assert.notEqual(conflict.code, 0);
  }
  assert.equal((await getWorkItem(actor, created.id)).title, "终端更新任务");
  const denied = await cli(["project", "get", foreign.id]);
  assert.notEqual(denied.code, 0);
  assert.ok(!(denied.stdout + denied.stderr).includes(foreign.name));
  const reader = await createToken(actor, {
    name: "只读CLI",
    tier: "READ_ONLY",
    projectWhitelist: [project.id],
  });
  const readonlyCreate = await cli(
    ["work-item", "create", "--project", project.id, "--title", "只读不应创建"],
    reader.token,
  );
  assert.notEqual(readonlyCreate.code, 0);
  assert.ok(
    !(readonlyCreate.stdout + readonlyCreate.stderr).includes(reader.token),
  );
  assert.equal(await count(project.id), 101);
  await revokeToken(actor, credential.row.id);
  const revoked = await cli(["auth", "status"]);
  assert.equal(revoked.code, 3);
  assert.ok(!(revoked.stdout + revoked.stderr).includes(token));
  console.log("PASS 乐观锁/项目白名单/只读权限/吊销拒绝与凭据保护");
  console.log(
    "cli acceptance passed: 3 workflows and permission/recovery checks",
  );
} finally {
  await app.close();
  await sql.end({ timeout: 5 });
  await rm(directory, { recursive: true, force: true });
}

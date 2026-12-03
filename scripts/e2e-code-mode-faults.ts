import "./_env.ts";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { spawn } from "node:child_process";
import { setTimeout as delay } from "node:timers/promises";
import { eq } from "drizzle-orm";
import { db, sql, createIndependentSql, onReservedConnection } from "../src/db/index.ts";
import { member, role, roleAssignment, workItem } from "../src/db/schema.ts";
import { loadActor } from "../src/server/auth/actor-loader.ts";
import { createProject } from "../src/server/services/project.service.ts";
import { assistantCodeAccess } from "../src/server/services/code-mode-access.ts";
import { ALL_TOOLS } from "../src/server/application/capabilities/tools.ts";
import { codeMode } from "../src/server/application/code-mode/service.ts";
import * as repo from "../src/server/repos/code-mode.repo.ts";

type Task = { actorId: string; projectId: string; namespace: string; requestId: string; plan?: { planId: string; hash: string; version: number } };
async function accessFor(task: Task) {
  const actor = (await loadActor(task.actorId))!;
  return assistantCodeAccess({ actor, projectIds: [task.projectId], check: async () => {} }, { namespace: task.namespace, tools: ALL_TOOLS });
}
if (process.argv[2]) {
  const task: Task = JSON.parse(process.env.FERONAVI_FAULT_TASK!);
  try {
    const access = await accessFor(task);
    if (process.argv[2] === "claim") {
      const claim = await repo.claimRequest(access.principal, task.requestId, "a".repeat(64), "execute");
      process.send?.({ started: claim.started, id: claim.request.id, generation: claim.request.generation });
    } else {
      const tool = ALL_TOOLS.find(tool => tool.name === (process.argv[2] === "cancel" ? "workitem.list" : "workitem.create"))!;
      const original = tool.handler;
      tool.handler = async (ctx, args) => {
        const value = await original(ctx, args);
        if (process.argv[2] === "cancel" || args.title === "失联子任务") {
          process.send?.({ entered: true });
          await delay(process.argv[2] === "cancel" ? 3500 : 60000);
        }
        return value;
      };
      if (process.argv[2] === "cancel") {
        await assert.rejects(codeMode.execute(access, { requestId: task.requestId, code: 'return await api.call("workitem.list",{projectId:input.projectId});', input: { projectId: task.projectId } }), { code: "CANCELLED" });
      } else await codeMode.commit(access, { requestId: task.requestId, ...task.plan!, userConfirmed: true });
    }
  } finally { await sql.end(); }
} else {
  const children: ReturnType<typeof spawn>[] = [];
  const independent = createIndependentSql();
  function child(mode: string, task: Task) {
    const processChild = spawn(process.execPath, ["scripts/e2e-code-mode-faults.ts", mode], { env: { ...process.env, FERONAVI_FAULT_TASK: JSON.stringify(task) }, stdio: ["ignore", "pipe", "pipe", "ipc"] });
    children.push(processChild);
    let errors = "";
    processChild.stderr!.on("data", data => { errors += data; });
    const event = new Promise<Record<string, unknown>>((resolve, reject) => {
      processChild.once("message", message => resolve(message as Record<string, unknown>));
      processChild.once("error", reject);
      processChild.once("exit", code => { if (code !== 0) reject(new Error(`故障子进程退出${code}: ${errors.slice(-1000)}`)); });
    });
    const closed = new Promise<void>((resolve, reject) => processChild.once("exit", (code, signal) => code === 0 || signal === "SIGKILL" ? resolve() : reject(new Error(`故障子进程退出${code}: ${errors.slice(-1000)}`))));
    // Failure is consumed even if a deliberate kill follows the observed IPC stage.
    void closed.catch(() => {});
    return { processChild, event, closed };
  }
  try {
    const [person] = await db.insert(member).values({ username: `fault-${randomUUID()}`, email: `${randomUUID()}@test.invalid`, name: "故障边界验收", passwordHash: "unused", status: "ACTIVE" }).returning();
    const [admin] = await db.select().from(role).where(eq(role.key, "ADMIN"));
    await db.insert(roleAssignment).values({ memberId: person!.id, roleId: admin!.id, scopeType: "ORG", scopeId: null });
    const actor = (await loadActor(person!.id))!;
    const project = await createProject(actor, { key: `F${randomUUID().replaceAll("-", "").slice(0, 8).toUpperCase()}`, name: "多进程故障隔离" });
    const task: Task = { actorId: actor.memberId, projectId: project.id, namespace: randomUUID(), requestId: randomUUID() };
    const access = await accessFor(task);
    const race = [child("claim", task), child("claim", task)];
    const claims = await Promise.all(race.map(worker => worker.event)); await Promise.all(race.map(worker => worker.closed));
    assert.equal(claims.filter(claim => claim.started).length, 1);
    const won = claims.find(claim => claim.started)!;
    await repo.finishRequest(String(won.id), String(won.generation), "completed", null);
    console.log("PASS 两个独立Node进程竞争相同请求，只允许一个执行者");

    const cancellation = { ...task, requestId: randomUUID() };
    const waiting = child("cancel", cancellation); await waiting.event;
    assert.equal((await repo.cancelRequest(access.principal, cancellation.requestId)).accepted, true);
    await waiting.closed;
    assert.equal((await repo.getRequest(access.principal, cancellation.requestId)).status, "cancelled");
    console.log("PASS 另一进程取消真实挂起读取，宿主结束后持久状态为cancelled");

    const prepared = await codeMode.execute(access, { requestId: randomUUID(), code: 'await api.propose("workitem.create",{projectId:input.projectId,type:"TASK",title:"ACK已提交"}); return true;', input: { projectId: project.id } });
    const stepId = (await repo.getPlan(access.principal, prepared.plan!.planId)).steps[0]!.id;
    const reserved = await independent.reserve(); let injected = false;
    const connection = new Proxy(reserved, { get(target, property) {
      if (property === "unsafe") return (...args: Parameters<typeof reserved.unsafe>) => {
        if (args[0] !== "commit") return reserved.unsafe(...args);
        return (async () => {
        const result = await reserved.unsafe(...args);
        if (args[0] === "commit" && !injected && (await db.select().from(workItem).where(eq(workItem.title, "ACK已提交"))).length) {
          injected = true; throw new Error("injected lost PostgreSQL COMMIT acknowledgement");
        }
        return result;
        })();
      };
      const value = Reflect.get(target, property); return typeof value === "function" ? value.bind(target) : value;
    } });
    try {
      const committed = await onReservedConnection(connection, () => codeMode.commit(access, { requestId: randomUUID(), ...prepared.plan!, userConfirmed: true }));
      assert.equal(injected, true); assert.equal(committed.execution.status, "succeeded");
      assert.equal((await repo.getPlan(access.principal, prepared.plan!.planId)).steps.find(step => step.id === stepId)!.verification, "verified");
    } finally { reserved.release(); }
    assert.equal((await db.select().from(workItem).where(eq(workItem.title, "ACK已提交"))).length, 1);
    console.log("PASS PostgreSQL真实事务已提交后ACK丢失，从持久回执恢复且不重放写入");

    const orphan = await codeMode.execute(access, { requestId: randomUUID(), code: 'const parent=await api.propose("workitem.create",{projectId:input.projectId,type:"TASK",title:"失联父任务"}); await api.propose("workitem.create",{projectId:input.projectId,type:"SUBTASK",parentId:api.ref(parent,["id"]),title:"失联子任务"}); return true;', input: { projectId: project.id } });
    const commitTask = { ...task, requestId: randomUUID(), plan: orphan.plan! };
    const dying = child("crash", commitTask); await dying.event; dying.processChild.kill("SIGKILL"); await dying.closed;
    await sql`update code_lease set expires_at=now()-interval '1 second' where request_id=(select id from code_request where request_key=${commitTask.requestId})`;
    await repo.recoverExpiredLeases();
    const recovered = await repo.getPlan(access.principal, orphan.plan!.planId);
    assert.equal(recovered.plan.status, "unknown"); assert.equal(recovered.steps[0]!.status, "succeeded"); assert.equal(recovered.steps[1]!.status, "unknown");
    const items = await db.select().from(workItem).where(eq(workItem.projectId, project.id));
    assert.equal(items.filter(item => item.title === "失联父任务").length, 1); assert.equal(items.filter(item => item.title === "失联子任务").length, 0);
    const repeated = await codeMode.commit(access, { requestId: randomUUID(), ...orphan.plan!, userConfirmed: true });
    assert.equal(repeated.execution.status, "unknown");
    assert.equal((await db.select().from(workItem).where(eq(workItem.projectId, project.id))).length, items.length);
    console.log("PASS 第二步骤事务中进程死亡：首步保留、未提交业务回滚、租约恢复unknown、重复提交不重放");
  } finally {
    for (const worker of children) if (worker.exitCode === null && worker.signalCode === null) worker.kill("SIGKILL");
    await independent.end(); await sql.end();
  }
}

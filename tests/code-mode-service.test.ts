// @vitest-environment node
import { randomUUID } from "node:crypto";
import { expect, it, vi } from "vitest";
import { createCodeModeService } from "../src/server/application/code-mode/service.ts";
import type { CodeAccess, CodeStepExecutor } from "../src/server/application/code-mode/types.ts";
import * as repository from "../src/server/repos/code-mode.repo.ts";
import { CodeExecutionContext, currentCodeContext, withCodeContext } from "../src/server/application/code-mode/context.ts";
import { db } from "../src/db/index.ts";
import type { CodePreparedStep, CodePlanDocument } from "../src/shared/code-mode.ts";
import { DomainError } from "../src/shared/errors.ts";
import { invokeCapability, readCapabilitySnapshot } from "../src/server/application/tool-gateway.ts";
vi.mock("../src/db/index.ts", () => ({ db: { transaction: async (fn: () => Promise<unknown>) => fn() }, sql: () => { throw Error("unexpected SQL in unit test"); } }));

function fixture() {
  const request = { id: randomUUID(), requestKey: "r1", generation: randomUUID(), status: "running", cancelRequested: false } as repository.CodeRequestRow;
  const store = { ...repository, claimRequest: vi.fn(async () => ({ started: true, request })), getRequest: vi.fn(async () => request),
    renewLease: vi.fn(async () => {}), finishRequest: vi.fn(async () => {}), savePreparedPlan: vi.fn(async () => ({} as repository.CodePlanRow)),
    reserveSearch: vi.fn(async () => {}), assertGeneration: vi.fn(async () => {}) };
  const access = { principal: { memberId: randomUUID(), origin: "token", credentialScope: randomUUID(), projectIds: [] },
    tools: [{ name: "fixture.read", kind: "read" }, { name: "fixture.write", kind: "write" }],
    canDiscover: async () => true, check: async () => {}, actorPolicyHash: async () => "fixture", revalidateRecord: async () => {}, read: async () => ({ items: [1, 2] }) } as unknown as CodeAccess;
  const executor: CodeStepExecutor = { prepare: async (_a, name, parameters) => ({ stepId: randomUUID(), toolName: name, parameters, title: "准备写入", policyVersion: "v1", preparation: null }), commitCost: () => 2, execute: async () => ({ output: {}, receipt: {}, approvalPending: false }) };
  return { store, access, executor, service: createCodeModeService(store, executor) };
}
it("多次读取后脚本报错再纠正，执行回执按各次事实复核并在原32次内完成最终交付", async () => {
  const { service, access, store } = fixture();
  const turn = new CodeExecutionContext();
  access.read = async (name, parameters) => {
    for (let i = 0; i < 3; i++) await readCapabilitySnapshot(name, parameters, async () => ({ ok: true }));
    currentCodeContext()!.captureRead(name, parameters, {});
    return { ok: true };
  };
  const policies: unknown[][] = [];
  access.revalidateRecord = async (_projects, _names, content) => {
    policies.push(content?.policy?.reads.map(read => read.parameters) ?? []);
    for (const read of content?.policy?.reads ?? []) await access.read(read.toolName, read.parameters);
    await readCapabilitySnapshot("fixture.verify", {}, async () => ({ ok: true }));
  };
  const first = turn.fork();
  await expect(service.execute(access, { requestId: "r1", code: 'for(const id of ["parent","child","children"])await api.call("fixture.read",{id});throw Error("bad projection");' }, first)).rejects.toHaveProperty("code");
  const saved = store.finishRequest.mock.calls[0] as unknown as Parameters<typeof repository.finishRequest>;
  store.getRequest.mockResolvedValue({ ...await store.getRequest(), status: "failed", reply: saved[3], accessPolicy: saved[5] });
  await withCodeContext(first, () => service.readRequest(access, "r1", false));
  const second = turn.fork();
  const result = await service.execute(access, { requestId: "r2", code: 'return await api.call("fixture.read",{id:"children"});' }, second);
  await withCodeContext(turn, () => readCapabilitySnapshot("fixture.verify", {}, async () => ({ ok: true })));
  expect(result.execution.status).toBe("completed");
  expect(policies).toEqual([[{ id: "parent" }, { id: "child" }, { id: "children" }], [{ id: "children" }]]);
  expect(turn.budget.used).toBe(27);
  expect(result.facts.some(fact => fact.error)).toBe(false);
  expect(turn.incomplete).toBe(true);
});
it.each([
  { code: "return {privateField:undefined};", reason: "undefined", path: [0] },
  { code: "await api.call('fixture.read',{}); return {privateField:[NaN]};", reason: "non_finite", path: [0, 0] },
  { code: "await api.propose('fixture.write',{}); return {privateField:Promise.resolve(1)};", reason: "non_plain_object", path: [0] },
] as const)("持久执行错误继续携带可修复JSON诊断：$reason", async ({ code, reason, path }) => {
  const { service, access, store } = fixture();
  const error = await service.execute(access, { requestId: "r1", code }).catch(error => error);
  expect(error).toMatchObject({ code: "INVALID_JSON", phase: "result", jsonIssue: { reason, path } });
  const saved = store.finishRequest.mock.calls[0] as unknown as unknown[];
  expect(saved[4]).toMatchObject({ code: "INVALID_JSON", phase: "result", jsonIssue: { reason, path } });
  expect(JSON.stringify(saved[4])).not.toContain("privateField");
  expect(store.savePreparedPlan).not.toHaveBeenCalled();
});
it("取消后及时返回，实际宿主结束前保留请求租约且不保存计划", async () => {
  const {service,access,store}=fixture();
  let release!:()=>void,started!:()=>void;
  const ready=new Promise<void>(resolve=>{started=resolve;});
  access.read=()=>new Promise(resolve=>{release=()=>resolve({ok:true});started();});
  const controller=new AbortController(),context=new CodeExecutionContext();
  const attempt=service.execute(access,{requestId:"r1",code:'return await api.call("fixture.read",{});'},context,controller.signal);
  const settled=attempt.then(()=>true,()=>true);
  await ready;controller.abort();
  try {
    expect(await Promise.race([settled,new Promise(resolve=>setTimeout(()=>resolve(false),100))])).toBe(true);
    expect(store.finishRequest).not.toHaveBeenCalled();
    expect(store.savePreparedPlan).not.toHaveBeenCalled();
  } finally {release();await settled;await context.drain();}
});
it("脚本只读并计算，宿主控制字段不能被结果覆盖", async () => {
  const { service, access } = fixture();
  const reply = await service.execute(access, { requestId: "r1", code: 'const r=await api.call("fixture.read",{}); return {execution:"forged",count:r.items.length};' });
  expect(reply.result).toEqual({ execution: "forged", count: 2 });
  expect(reply.execution.status).toBe("completed");
  expect(reply.plan).toBeNull();
});
it.each([false, true])("聚合结果交付前重新核验先前读取，撤权后不交付或保存计划（prepare=%s）", async prepare => {
  const { service, access, store } = fixture();
  const context = new CodeExecutionContext();
  access.read = async () => {
    context.captureRead("fixture.read", {}, { id: "read-resource" });
    return { title: "restricted result" };
  };
  access.revalidateRecord = vi.fn(async (_projects, _names, content) => {
    expect(content?.policy?.reads).toEqual([{ toolName: "fixture.read", parameters: {}, resources: [] }]);
    expect(content?.plan?.document?.steps.length ?? 0).toBe(prepare ? 1 : 0);
    throw new DomainError("FORBIDDEN", "access revoked after read", null);
  });
  await expect(service.execute(access, { requestId: "r1", code: 'const row=await api.call("fixture.read",{});' + (prepare ? 'await api.propose("fixture.write",{});' : '') + 'return row.title;' }, context)).rejects.toHaveProperty("code", "FORBIDDEN");
  expect(access.revalidateRecord).toHaveBeenCalledOnce();
  expect(store.savePreparedPlan).not.toHaveBeenCalled();
  const saved = store.finishRequest.mock.calls[0] as unknown as unknown[];
  expect(saved[3]).toMatchObject({ result: null, plan: null, execution: { status: "failed" } });
});
it("交付整体复核的宿主读取仍消耗共享预算，超额时不返回结果", async () => {
  const { service, access, store } = fixture();
  const context = new CodeExecutionContext();
  context.budget.reserve(32);
  access.revalidateRecord = async () => { await readCapabilitySnapshot("fixture.read", {}, async () => ({ ok: true })); };
  await expect(service.execute(access, { requestId: "r1", code: "return true;" }, context)).rejects.toHaveProperty("code", "CALL_BUDGET_EXCEEDED");
  expect(store.savePreparedPlan).not.toHaveBeenCalled();
});
it("交付复核期间取消不保存计划，持久状态为cancelled", async () => {
  const { service, access, store } = fixture();
  const controller = new AbortController();
  access.revalidateRecord = async () => { controller.abort(); };
  await expect(service.execute(access, { requestId: "r1", code: 'await api.propose("fixture.write",{});return true;' }, undefined, controller.signal)).rejects.toHaveProperty("code", "CANCELLED");
  expect(store.savePreparedPlan).not.toHaveBeenCalled();
  const saved = store.finishRequest.mock.calls[0] as unknown as unknown[];
  expect(saved[3]).toMatchObject({ execution: { status: "cancelled" }, plan: null });
});
it("脚本捕获禁止调用也保留失败事实并消耗共享调用额度", async () => {
  const { service, access } = fixture();
  const result = await service.execute(access, { requestId: "r1", code: 'for(let i=0;i<32;i++){try{await api.call("unavailable",{});}catch{}}return true;' });
  expect(result.execution.calls).toBe(32);
  expect(result.execution.incomplete).toBe(true);
  expect(result.facts.some(fact => fact.error?.code === "FORBIDDEN")).toBe(true);
});
it("同一助手轮次的后续脚本不能给旧读取绑定新角色策略", async () => {
  const { service, access, store } = fixture();
  const context = new CodeExecutionContext();
  await service.execute(access, { requestId: "r1", code: "return true;" }, context);
  access.actorPolicyHash = async () => "changed";
  await expect(service.execute(access, { requestId: "r2", code: "return true;" }, context)).rejects.toHaveProperty("code", "POLICY_CHANGED");
  expect(store.claimRequest).toHaveBeenCalledOnce();
});
it("准备尝试消耗整轮预算，即使未读取业务快照", async () => {
  const { service, access } = fixture();
  const reply = await service.execute(access, { requestId: "r1", code: 'await api.propose("fixture.write",{}); return true;' });
  expect(reply.execution.calls).toBe(1);
});
it("脚本失败或最终响应超限时不保存可提交计划", async () => {
  for (const code of ['await api.propose("fixture.write",{}); throw Error("fail");', 'await api.propose("fixture.write",{}); return "x".repeat(2000);']) {
    const { service, access, store } = fixture();
    await expect(service.execute(access, { requestId: "r1", code, responseBytes: 1024 })).rejects.toHaveProperty("code");
    expect(store.savePreparedPlan).not.toHaveBeenCalled();
  }
});
it("未捕获的宿主失败也保存有界失败事实和已消耗预算", async () => {
  const { service, access, store } = fixture();
  await expect(service.execute(access, { requestId: "r1", code: 'await api.call("unavailable",{});return true;' })).rejects.toHaveProperty("code");
  const saved = store.finishRequest.mock.calls[0] as unknown as unknown[];
  expect(saved[3]).toMatchObject({ result: null, plan: null, execution: { status: "failed", calls: 1, incomplete: true }, facts: [{ error: { code: "FORBIDDEN" } }] });
});
it("失败回执保留读取权限依据，资料撤权后不能再读取分页事实", async () => {
  const { service, access, store } = fixture();
  const context = new CodeExecutionContext();
  let revoked = false;
  access.read = async (name, parameters) => {
    const value = { items: [{ id: "restricted", title: "受限资料" }], total: 42 };
    context.captureRead(name, parameters, value);
    context.record(name, parameters, value);
    return value;
  };
  access.revalidateRecord = async (_projects, _names, content) => {
    if (revoked && content?.policy?.reads.length) throw new DomainError("FORBIDDEN", "资料读取权限已撤销", null);
  };
  await expect(service.execute(access, { requestId: "r1", code: 'await api.call("fixture.read",{}); throw Error("failed");' }, context)).rejects.toHaveProperty("code");
  const saved = store.finishRequest.mock.calls[0] as unknown as Parameters<typeof repository.finishRequest>;
  store.getRequest.mockResolvedValue({ ...await store.getRequest(), status: "failed", reply: saved[3], accessPolicy: saved[5] });
  await expect(service.readRequest(access, "r1", false)).resolves.toMatchObject({ facts: [{ pagination: { total: 42 } }] });
  revoked = true;
  await expect(service.readRequest(access, "r1", false)).rejects.toHaveProperty("code", "FORBIDDEN");
});
it.each(["completed", "failed"])("%s回执的内部核验不要求开放直接调用，资料撤权仍拒绝读取", async status => {
  const { service, access, store } = fixture();
  const policy = { version: 1, actorPolicyHash: "fixture", reads: [{ toolName: "fixture.read", parameters: {}, resources: [] }] };
  const facts = ["read", "verify"].map(phase => ({ toolName: phase === "read" ? "fixture.read" : "comment.list", phase,
    observedAt: new Date().toISOString(), parametersHash: "hash", complete: true }));
  store.getRequest.mockResolvedValue({ ...await store.getRequest(), status, accessPolicy: policy,
    reply: { version: 1, result: { title: "可访问的资料" }, facts, plan: null,
      execution: { executionId: "record", requestId: "r1", status, calls: 2, incomplete: status === "failed" } } as repository.CodeRequestRow["reply"] });
  let revoked = false;
  access.revalidateRecord = async (_projects, names, content) => {
    if (names.includes("comment.list") || !content?.policy?.reads.length || revoked) throw new DomainError("FORBIDDEN", "资料不可访问", null);
  };
  await expect(service.readRequest(access, "r1")).resolves.toMatchObject({ result: { title: "可访问的资料" }, facts: [
    { toolName: "fixture.read", phase: "read" }, { toolName: "comment.list", phase: "verify" },
  ] });
  store.claimRequest.mockResolvedValue({ started: false, request: await store.getRequest() });
  await expect(service.execute(access, { requestId: "r1", code: "return true;" })).resolves.toMatchObject({ execution: { status } });
  revoked = true;
  await expect(service.readRequest(access, "r1")).rejects.toHaveProperty("code", "FORBIDDEN");
});
it.each(["read", "prepare", "commit"])("%s阶段的显式能力撤权仍阻止回执交付", async phase => {
  const { service, access, store } = fixture();
  store.getRequest.mockResolvedValue({ ...await store.getRequest(), status: "completed", accessPolicy: { version: 1, actorPolicyHash: "fixture", reads: [] },
    reply: { version: 1, result: true, plan: null,
      facts: [{ toolName: "comment.list", phase, observedAt: new Date().toISOString(), parametersHash: "hash", complete: true }],
      execution: { executionId: "record", requestId: "r1", status: "completed", calls: 1, incomplete: false } } as repository.CodeRequestRow["reply"] });
  access.revalidateRecord = async (_projects, names) => {
    if (names.includes("comment.list")) throw new DomainError("FORBIDDEN", "直接调用能力未开放", null);
  };
  await expect(service.readRequest(access, "r1")).rejects.toHaveProperty("code", "FORBIDDEN");
});
it("失败记录装不下完整权限依据时仅保留失败状态，不交付脱离授权的事实", async () => {
  const { service, access, store } = fixture();
  const context = new CodeExecutionContext();
  access.actorPolicyHash = async () => "a".repeat(64);
  access.read = async () => {
    const value = { items: [1], total: 42 };
    context.captureRead("fixture.read", { filter: "x".repeat(262040) }, value);
    context.record("fixture.read", {}, value);
    return value;
  };
  await expect(service.execute(access, { requestId: "r1", code: 'await api.call("fixture.read",{}); throw Error("failed");' }, context)).rejects.toHaveProperty("code");
  const saved = store.finishRequest.mock.calls[0] as unknown as Parameters<typeof repository.finishRequest>;
  store.getRequest.mockResolvedValue({ ...await store.getRequest(), status: "failed", reply: saved[3], accessPolicy: saved[5] });
  await expect(service.readRequest(access, "r1", false)).resolves.toMatchObject({ result: null, facts: [], execution: { status: "failed", incomplete: true } });
});
it("execute的写操作只能登记准备，不能调用执行器", async () => {
  const { service, access, executor, store } = fixture();
  executor.execute = vi.fn(executor.execute);
  const reply = await service.execute(access, { requestId: "r1", code: 'await api.propose("fixture.write",{}); return "待确认";' });
  expect(reply.plan?.preview).toHaveLength(1);
  expect(executor.execute).not.toHaveBeenCalled();
  expect(store.savePreparedPlan).toHaveBeenCalledOnce();
});
it("同请求重复执行只返回存量状态，不再运行脚本", async () => {
  const { access, store, executor } = fixture();
  store.claimRequest.mockResolvedValue({ started: false, request: { ...await store.getRequest(), status: "running" } });
  access.read = vi.fn(access.read);
  const reply = await createCodeModeService(store, executor).execute(access, { requestId: "r1", code: 'return await api.call("fixture.read",{});' });
  expect(reply.execution.status).toBe("running");
  expect(access.read).not.toHaveBeenCalled();
});

function commitFixture() {
  const { store, access, executor } = fixture();
  const step: CodePreparedStep = { stepId: randomUUID(), toolName: "fixture.write", parameters: {}, title: "写入", policyVersion: "v1", preparation: null };
  const document = { id: randomUUID(), steps: [step] } as CodePlanDocument;
  const receipt = { output: { id: "created" }, receipt: { value: { id: "created" } } };
  const stored = { plan: { id: document.id, document, status: "committing" }, request: { projectIds: [] },
    steps: [{ id: step.stepId, status: "succeeded", verification: "verified", result: receipt }] } as unknown as Awaited<ReturnType<typeof repository.getPlan>>;
  const commitStore = { ...store, getPlan: vi.fn(async () => stored), claimCommit: vi.fn(async () => ({ ...stored, started: true })),
    claimStep: vi.fn(async () => {}), finishStep: vi.fn(async () => true), finishPlan: vi.fn(async () => {}) };
  return { store: commitStore, access, executor, stored, service: createCodeModeService(commitStore, executor),
    input: { requestId: "r1", planId: document.id, hash: "a".repeat(64), version: 1, userConfirmed: true as const } };
}
it("提交确认响应丢失后从持久回执恢复成功，不覆盖为unknown或重放写入", async () => {
  const { store, access, executor, service, input } = commitFixture();
  executor.execute = vi.fn(executor.execute);
  const transaction = vi.spyOn(db, "transaction");
  transaction.mockImplementationOnce(async callback => {
    await (callback as unknown as () => Promise<unknown>)();
    throw Error("lost commit acknowledgement");
  });
  try {
    const result = await service.commit(access, input);
    expect(result.execution.status).toBe("succeeded");
    expect(result.result).toMatchObject({ succeeded: 1 });
    expect(executor.execute).toHaveBeenCalledOnce();
    expect(store.finishStep).toHaveBeenCalledOnce();
  } finally { transaction.mockRestore(); }
});
it("不同请求重复提交返回持久步骤摘要，不再执行写入", async () => {
  const { store, access, executor, stored, service, input } = commitFixture();
  stored.plan.status = "succeeded";
  store.claimCommit.mockResolvedValue({ ...stored, started: false });
  executor.execute = vi.fn(executor.execute);
  const result = await service.commit(access, input);
  expect(result.execution.status).toBe("succeeded");
  expect(result.result).toMatchObject({ succeeded: 1, steps: [{ status: "succeeded", verification: "verified" }] });
  expect(executor.execute).not.toHaveBeenCalled();
});
it("删除后的重复提交只返回持久状态，完整计划仍按原资料权限核验", async () => {
  const { store, access, executor, stored, service, input } = commitFixture();
  stored.plan.status = "succeeded";
  stored.request.accessPolicy = { version: 1, actorPolicyHash: "fixture", reads: [{ toolName: "fixture.read", parameters: { id: "removed" }, resources: [] }] };
  store.claimCommit.mockResolvedValue({ ...stored, started: false });
  access.revalidateRecord = async (_projects, _names, content) => {
    if (content?.policy?.reads.length) throw Object.assign(new Error("removed detail"), { code: "NOT_FOUND" });
  };
  executor.execute = vi.fn(executor.execute);
  const result = await service.commit(access, input);
  expect(result.result).toMatchObject({ succeeded: 1 });
  expect(JSON.stringify(result)).not.toContain("removed");
  expect(executor.execute).not.toHaveBeenCalled();
  const saved = store.finishRequest.mock.calls[0] as unknown as unknown[];
  expect(saved[5]).toMatchObject({ version: 1, reads: [] });
  await expect(service.readPlan(access, input.planId)).rejects.toHaveProperty("code", "NOT_FOUND");
});
it("提交的轻量状态不携带未绑定资源权限的派生事实，完整回执仍重新授权", async () => {
  const { store, access, executor, stored, service, input } = commitFixture();
  stored.request.accessPolicy = { version: 1, actorPolicyHash: "fixture", reads: [{ toolName: "fixture.read", parameters: { id: "protected" }, resources: [] }] };
  const request = await store.getRequest();
  store.finishRequest.mockImplementation(async (...args: unknown[]) => {
    Object.assign(request, { status: args[2], reply: args[3], error: args[4], accessPolicy: args[5] });
  });
  executor.execute = async () => {
    await readCapabilitySnapshot("fixture.read", { id: "protected" }, async () => ({ items: [1, 2], total: 42 }));
    return { output: { id: "created" }, receipt: {}, approvalPending: false };
  };
  const result = await service.commit(access, input);
  expect(result.execution).toMatchObject({ status: "succeeded", calls: 1, incomplete: true });
  expect(result.result).toMatchObject({ succeeded: 1 });
  expect(result.facts).toEqual([]);
  access.revalidateRecord = async (_projects, _names, content) => {
    if (content?.policy?.reads.length) throw new DomainError("NOT_FOUND", "资料读取权限已撤销", null);
  };
  await expect(service.readRequest(access, input.requestId, false)).resolves.toMatchObject({ facts: [], result: { succeeded: 1 } });
  await expect(service.readPlan(access, input.planId)).rejects.toHaveProperty("code", "NOT_FOUND");
});

it("持久执行保留由真实契约推导的字段纠错诊断并继续抛给调用方", async () => {
  const { service, access, store } = fixture();
  access.outputSchema = () => ({ type: "object", properties: { items: { type: "array", items: { type: "integer" } } }, additionalProperties: false });
  const error = await service.execute(access, { requestId: "r1", code: 'const value=await api.call("fixture.read",{});return value.privateWrongField;' }).catch(error => error);
  const issue = { toolName: "fixture.read", locations: [{ path: [], fields: ["items"], complete: true }] };
  expect(error).toMatchObject({ code: "SANDBOX_SCHEMA_FIELD_ERROR", schemaIssue: issue });
  const saved = store.finishRequest.mock.calls[0] as unknown as unknown[];
  expect(saved[4]).toMatchObject({ schemaIssue: issue });
  expect(JSON.stringify(saved[4])).not.toContain("privateWrongField");
});

it("失败脚本回读复核的当前业务值可直接交给模型，不再丢弃后要求重复查询", async () => {
  const { service, access, store } = fixture();
  const recovery = { reads: [{ toolName: "fixture.read", parameters: {}, observedAt: "2026-12-01T13:00:00.000Z", value: { items: [1, 2] } }], complete: true };
  access.revalidateRecord = async () => recovery;
  store.getRequest.mockResolvedValue({ ...await store.getRequest(), status: "failed", reply: { version: 1, result: null, facts: [], plan: null, execution: { executionId: "e", requestId: "r", status: "failed", calls: 2, incomplete: true } }, accessPolicy: { version: 1, actorPolicyHash: "fixture", reads: [] } } as repository.CodeRequestRow);
  const reply = await service.readRequest(access, "r", false);
  expect(reply).toMatchObject({ recovery, result: null, plan: null, execution: { status: "failed", incomplete: true } });
});

it("持久失败回执保留参数诊断，按诊断修正后在同一权限和预算内读取成功", async () => {
  const { service, access, store } = fixture();
  const definition = { name: "fixture.read", kind: "read" as const, description: "fixture",
    inputSchema: { type: "object", properties: { workItemId: { type: "string", format: "uuid" } }, required: ["workItemId"], additionalProperties: false },
    outputSchema: { type: "object", properties: { ok: { type: "boolean" } }, required: ["ok"] }, handler: async () => ({ ok: true }) };
  access.tools = [definition];
  access.read = async (_name, args) => invokeCapability({ authorize: async () => ({}) as never, revalidate: async () => {} }, definition, args);
  const turn = new CodeExecutionContext();
  await service.execute(access, { requestId: "bad", input: { id: "11111111-1111-4111-8111-111111111111" }, code: 'return await api.call("fixture.read",{id:input.id});' }, turn.fork()).catch(() => {});
  const saved = store.finishRequest.mock.calls[0] as unknown as Parameters<typeof repository.finishRequest>;
  const reply = saved[3] as unknown as import("../src/shared/code-mode.ts").CodeReply;
  const issue = reply.facts.find(fact => fact.error?.parameterIssue)?.error?.parameterIssue;
  expect(issue).toEqual({ toolName: "fixture.read", fields: ["workItemId"], required: ["workItemId"], complete: true });
  expect(reply.execution.status).toBe("failed");
  const corrected = await service.execute(access, { requestId: "fixed", input: { id: "11111111-1111-4111-8111-111111111111", field: issue!.required[0] }, code: 'return await api.call("fixture.read",{[input.field]:input.id});' }, turn.fork());
  expect(corrected.execution.status).toBe("completed");
  expect(corrected.result).toEqual({ ok: true });
  expect(turn.budget.used).toBe(2);
});

// @vitest-environment node
import { createServer } from "node:http";
import { expect, it } from "vitest";
import { runHttpAssistantBenchmark, benchmarkHttpFailureDiagnostic } from "../scripts/support/code-mode-benchmark-http.ts";
import { hasBenchmarkReadEvidence } from "../scripts/support/code-mode-benchmark.ts";

it.each([
  { phase: "conversation-create", failAt: "/conversations", status: 503, payload: "proxy secret", code: undefined },
  { phase: "assistant-message", failAt: "/messages", status: 400, payload: { code: "VALIDATION", message: "secret", details: { token: "secret" } }, code: "VALIDATION" },
  { phase: "action-confirm", failAt: "/actions/action", status: 409, payload: { code: "VERSION_CONFLICT", message: "secret" }, code: "VERSION_CONFLICT" },
  { phase: "action-confirm", failAt: "/actions/action", status: 500, payload: { code: "SECRET_UNTRUSTED", message: "secret" }, code: undefined },
] as const)("HTTP失败保留安全诊断：$phase/$status", async ({ phase, failAt, status, payload, code }) => {
  const server = createServer((request, response) => {
    const failed = request.url!.endsWith(failAt);
    response.statusCode = failed ? status : 200;
    response.end(failed ? typeof payload === "string" ? payload : JSON.stringify(payload)
      : JSON.stringify(request.url!.endsWith("/conversations") ? { id: "secret-conversation" }
        : { message: { reply: { ok: true, actions: [{ id: "action", status: "pending" }] } } }));
  });
  await new Promise<void>(done => server.listen(0, "127.0.0.1", done));
  try {
    const error = await runHttpAssistantBenchmark({ base: `http://127.0.0.1:${(server.address() as { port: number }).port}`, token: "secret-token", projectId: "secret-project", mode: "tools", create: true, question: "secret-question", usage: () => {} }).catch(error => error);
    expect(error).toMatchObject({ code: "BENCHMARK_HTTP_FAILURE", status, requestPhase: phase });
    expect(error.businessCode).toBe(code);
    expect(benchmarkHttpFailureDiagnostic(error)).toEqual({ httpStatus: status, requestPhase: phase, ...(code ? { businessCode: code } : {}) });
    expect(JSON.stringify(error)).not.toContain("secret");
    expect(JSON.stringify(error)).not.toContain("SECRET_UNTRUSTED");
  } finally { await new Promise<void>(done => server.close(() => done())); }
});

it("HTTP报告只接受固定阶段、有效状态和白名单业务错误码", () => {
  expect(benchmarkHttpFailureDiagnostic({ code: "BENCHMARK_HTTP_FAILURE", requestPhase: "secret", status: 900, businessCode: "secret", body: "secret" })).toEqual({});
  expect(benchmarkHttpFailureDiagnostic({ requestPhase: "action-confirm", status: 409, businessCode: "CONFLICT" })).toEqual({});
});

it.each([
  { name: "两个明确详情", tools: ["workitem.get", "workitem.get"], ids: [["parent"], ["child"]], valid: true },
  { name: "重复读取同一详情", tools: ["workitem.get", "workitem.get"], ids: [["parent"], ["parent"]], valid: false },
  { name: "列表中出现两个资源", tools: ["workitem.list"], ids: [["parent", "child"]], valid: false },
  { name: "单次详情含多个资源身份", tools: ["workitem.get"], ids: [["parent", "child"]], valid: false },
  { name: "参数变体仍是同一详情", tools: ["workitem.get", "workitem.get"], ids: [["parent"], ["parent"]], verified: true, valid: false },
] as const)("HTTP创建证据：$name", async ({ tools, ids, valid, ...variant }) => {
  let confirmed = false;
  const server = createServer((request, response) => {
    const evidence = tools.map((toolName, i) => ({ toolName, projectId: "project", resources: ids[i]!.map(id => ({ kind: "workItem", id })),
      ...("verified" in variant ? { verificationReads: [{ toolName, parameters: { workItemId: "parent", ...(i ? { projectId: "project" } : {}) } }] } : {}) }));
    const value = request.url?.endsWith("/conversations") ? { id: "conversation" }
      : request.url?.endsWith("/actions/action") ? (confirmed = true, { message: { reply: { actions: [{ id: "action", status: "confirmed", result: [] }] } } })
      : { message: { reply: { ok: true, answer: "完成", evidence, ...(!confirmed ? { actions: [{ id: "action", status: "pending" }] } : {}) } } };
    response.setHeader("content-type", "application/json"); response.end(JSON.stringify(value));
  });
  await new Promise<void>(done => server.listen(0, "127.0.0.1", done));
  try {
    const result = await runHttpAssistantBenchmark({ base: `http://127.0.0.1:${(server.address() as { port: number }).port}`, token: "isolated-token", projectId: "project", mode: "tools", create: true, question: "创建父子任务", usage: () => {} });
    expect(hasBenchmarkReadEvidence("create", result.reads)).toBe(valid);
    expect(hasBenchmarkReadEvidence("create", result.reads.filter(read => !read.afterConfirmation))).toBe(false);
  } finally { await new Promise<void>(done => server.close(() => done())); }
});

it("父子任务分阶段确认时累计真实回执，最后只读核验两个已确认对象", async () => {
  let messages=0;
  const questions:string[]=[];
  const parent={id:"parent",title:"基准父任务",type:"TASK"};
  const child={id:"child",title:"基准子任务",type:"SUBTASK",parentId:"parent"};
  const server=createServer(async(request,response)=>{
    let bytes="";for await(const part of request)bytes+=part;
    const body=bytes?JSON.parse(bytes):{};const path=request.url!;let value:unknown;
    if(path.endsWith("/conversations"))value={id:"conversation"};
    else if(path.endsWith("/messages")){
      messages++;questions.push(body.question);
      value={message:{reply:{ok:true,answer:messages<3?"待确认":'{"created":2,"linked":true}',
        ...(messages<3?{actions:[{id:messages===1?"parent-action":"child-action",status:"pending"}]}:{evidence:[
          {toolName:"workitem.get",verificationReads:[{toolName:"workitem.get",parameters:{workItemId:"parent"}}]},
          {toolName:"workitem.get",verificationReads:[{toolName:"workitem.get",parameters:{workItemId:"child"}}]},
        ]})}}};
    }else if(path.endsWith("/actions/parent-action"))value={message:{reply:{actions:[{id:"parent-action",status:"confirmed",result:parent}]}}};
    else if(path.endsWith("/actions/child-action"))value={message:{reply:{actions:[{id:"child-action",status:"confirmed",result:child}]}}};
    else response.statusCode=404;
    response.setHeader("content-type","application/json");response.end(JSON.stringify(value??{}));
  });
  await new Promise<void>(done=>server.listen(0,"127.0.0.1",done));
  try{
    const result=await runHttpAssistantBenchmark({base:`http://127.0.0.1:${(server.address() as {port:number}).port}`,token:"isolated-token",projectId:"project",mode:"tools",create:true,question:"创建父子任务",usage:()=>{}});
    expect(messages).toBe(3);expect(result.confirmations).toBe(2);
    expect(questions[1]).toContain('"id":"parent"');
    expect(questions[2]).toContain("本轮只读验收");
    expect(questions[2]).toContain('"id":"parent"');expect(questions[2]).toContain('"id":"child"');
    expect(questions[2]).toContain("逐一读取详情");
    expect(result.reads.filter(r=>r.toolName==="workitem.get"&&r.afterConfirmation)).toHaveLength(2);
  }finally{await new Promise<void>(done=>server.close(()=>done()));}
});

it.each(["tools", "code"] as const)("%s HTTP验收先读取完整建议再确认，确认后通过新消息取得权威回读", async mode => {
  let messages = 0, planRead = false, confirmed = false;
  const requests: { path: string; body: Record<string, unknown> }[] = [];
  const projectId = "project";
  const items = [{ id: "parent", title: "基准父任务", type: "TASK" }, { id: "child", title: "基准子任务", type: "SUBTASK", parentId: "parent" }];
  const plan = { planId: "plan", hash: "hash", version: 1 };
  const fullPlan = { status: "prepared", hash: "hash", document: { id: "plan", version: 1, projectIds: [projectId], steps: [{}] }, steps: items.map(result => ({ result })) };
  const server = createServer(async (request, response) => {
    let bytes = "";
    for await (const part of request) bytes += part;
    const body = bytes ? JSON.parse(bytes) : {};
    const path = request.url!;
    requests.push({ path, body });
    let value: unknown;
    if (request.headers.authorization !== "Bearer isolated-token") response.statusCode = 401;
    if (path === "/api/v1/rag/conversations") value = { id: "conversation" };
    else if (path.endsWith("/messages")) {
      messages++;
      if (messages === 1) value = { message: { reply: { ok: true, answer: "待确认", usage: { attempts: [{ totalTokens: 7 }] }, ...(mode === "tools" ? { actions: [{ id: "action", status: "pending" }] } : { codeExecutions: [{ plan }] }) } } };
      else if (confirmed) value = { message: { reply: { ok: true, answer: '{"created":2,"linked":true}', usage: { attempts: [{ totalTokens: 3 }] }, evidence: [{ toolName: "workitem.children", verificationReads: [{ toolName: "workitem.children", parameters: { workItemId: "parent" } }] }] } } };
      else response.statusCode = 409;
    } else if (mode === "tools" && path.endsWith("/actions/action")) {
      confirmed = body.decision === "confirm";
      value = { message: { reply: { actions: [{ id: "action", status: "confirmed", result: items }] } } };
    } else if (mode === "code" && path.endsWith("/plans/plan")) { planRead = true; value = fullPlan; }
    else if (mode === "code" && path.endsWith("/plans/plan/decision")) {
      confirmed = planRead && body.hash === "hash" && body.version === 1 && body.decision === "confirm";
      value = { ...fullPlan, status: confirmed ? "succeeded" : "failed" };
    } else response.statusCode = 404;
    response.setHeader("content-type", "application/json"); response.end(JSON.stringify(value ?? {}));
  });
  await new Promise<void>(done => server.listen(0, "127.0.0.1", done));
  const address = server.address() as { port: number };
  const usage: unknown[] = [];
  try {
    const result = await runHttpAssistantBenchmark({ base: `http://127.0.0.1:${address.port}`, token: "isolated-token", projectId, mode, create: true, question: "创建父子任务", usage: attempts => usage.push(...attempts) });
    expect(result.answer).toBe('{"created":2,"linked":true}');
    expect(result.reads).toMatchObject([{ toolName: "workitem.children", success: true, afterConfirmation: true }]);
    expect(usage).toEqual([{ totalTokens: 7 }, { totalTokens: 3 }]);
    expect(requests[0]!.body).toMatchObject({ projectId, toolMode: mode });
    expect(requests.at(-1)!.body.question).toContain("本轮只读验收");
    expect(result.confirmations).toBe(1);
  } finally { await new Promise<void>(done => server.close(() => done())); }
});

it("HTTP助手失败仍保留服务端失败用量，不能把空reply当作正确结果", async () => {
  const server = createServer((request, response) => {
    response.setHeader("content-type", "application/json");
    response.end(JSON.stringify(request.url?.endsWith("/messages") ? { message: { reply: { ok: false, usage: { attempts: [{ totalTokens: 11, outcome: "failed" }] } } } } : { id: "conversation" }));
  });
  await new Promise<void>(done => server.listen(0, "127.0.0.1", done));
  const address = server.address() as { port: number }, usage: unknown[] = [];
  try {
    await expect(runHttpAssistantBenchmark({ base: `http://127.0.0.1:${address.port}`, token: "isolated-token", projectId: "project", mode: "tools", create: false, question: "读取", usage: attempts => usage.push(...attempts) })).rejects.toMatchObject({ code: "BENCHMARK_ASSISTANT_FAILURE" });
    expect(usage).toEqual([{ totalTokens: 11, outcome: "failed" }]);
  } finally { await new Promise<void>(done => server.close(() => done())); }
});

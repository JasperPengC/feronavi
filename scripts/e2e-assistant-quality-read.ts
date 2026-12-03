import "./_env.ts";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { eq } from "drizzle-orm";
import { db, sql } from "../src/db/index.ts";
import { member, role, roleAssignment, testCase } from "../src/db/schema.ts";
import { loadActor } from "../src/server/auth/actor-loader.ts";
import { createProject } from "../src/server/services/project.service.ts";
import { createTestCase } from "../src/server/services/test-case.service.ts";
import { createTestPlan, transitionTestPlan, startTestRun, recordTestRun, completeTestRun, createTestRunDefect, linkTestRunDefect } from "../src/server/services/test-run.service.ts";
import { createWorkItem } from "../src/server/services/work-item.service.ts";
import { getChangeContext } from "../src/server/services/requirement-change.service.ts";
import { ALL_TOOLS } from "../src/server/application/capabilities/tools.ts";
import { executeAssistantTool } from "../src/server/services/assistant-tools.ts";
import { assertAssistantReplyReadable } from "../src/server/services/assistant-access.ts";
import { CodeExecutionContext, withCodeContext, currentCodeContext } from "../src/server/application/code-mode/context.ts";
import { CodeBudget } from "../src/server/application/code-mode/budget.ts";
import { codeMode } from "../src/server/application/code-mode/service.ts";
import { createToken, authenticateToken } from "../src/server/services/token.service.ts";
import { tokenCodeAccess, assistantCodeAccess } from "../src/server/services/code-mode-access.ts";
import { codeReadOutputSchema } from "../src/server/application/code-mode/read-output.ts";
import { AjvJsonSchemaValidator } from "@modelcontextprotocol/sdk/validation/ajv";
import type { RagChatResult } from "../src/shared/rag.ts";
import type { CodeJson } from "../src/shared/code-mode.ts";
import type { TestPlanReport, TestRunDetail } from "../src/shared/schemas/test-execution.ts";
import { chatRag } from "../src/server/services/rag.service.ts";
import { putSettings } from "../src/server/services/setting.service.ts";

if (!process.env.FERONAVI_TEST_DIRECTORY) throw new Error("必须使用随机隔离测试库");
try {
  const [person] = await db.insert(member).values({ username: `quality-${randomUUID()}`, email: `${randomUUID()}@test.invalid`, name: "质量读取验收", passwordHash: "unused", status: "ACTIVE" }).returning();
  const [admin] = await db.select().from(role).where(eq(role.key, "ADMIN"));
  await db.insert(roleAssignment).values({ memberId: person!.id, roleId: admin!.id, scopeType: "ORG", scopeId: null });
  const actor = (await loadActor(person!.id))!;
  const project = await createProject(actor, { key: `Q${randomUUID().replaceAll("-", "").slice(0, 8).toUpperCase()}`, name: "质量读取隔离验收" });
  const bearer = await createToken(actor, { name: "质量读取", tier: "READ_ONLY", projectWhitelist: [project.id] });
  const identity = (await authenticateToken(bearer.token, "127.0.0.1"))!;
  const external = await tokenCodeAccess({ actor: identity.actor, token: identity.ctx }, ALL_TOOLS);
  const suiteTool = ALL_TOOLS.find(tool => tool.name === "testSuite.list")!;
  const suites = await external.read(suiteTool.name, { projectId: project.id });
  assert.equal(new AjvJsonSchemaValidator().getValidator(codeReadOutputSchema(suiteTool))(suites).valid, true, "外部Code实际值必须符合精确发现契约");
  assert.deepEqual(suites, { items: [], canManage: true }, "外部Code与内置助手均交付业务值");
  const item = await createWorkItem(actor, project.id, { title: "读取状态", type: "TASK" });
  const states = await external.read("workflow.states", { workflowId: item.workflowId });
  assert.ok(Array.isArray(states) && states.length > 0, "旧MCP数组信封在Code入口解包为业务数组");
  const internal = await assistantCodeAccess({ actor, projectIds: [project.id], check: async () => {} }, { namespace: randomUUID(), tools: ALL_TOOLS });
  const details = await internal.read("workitem.get", { projectId: project.id, workItemId: item.id });
  assert.equal((details as { workItem: { id: string } }).workItem.id, item.id, "内置Code发现契约声明的固定projectId由宿主处理");
  const created = await createTestCase(actor, project.id, { title: "需求覆盖用例", status: "READY", steps: [{ action: "读取分页", expected: "完整标记覆盖范围" }] });
  const requirement = await createWorkItem(actor, project.id, { title: "影响来源需求", type: "REQUIREMENT" });
  const affected = [];
  for (let index = 0; index < 3; index++) affected.push(await createWorkItem(actor, project.id, { title: `影响任务${index + 1}`, type: "TASK", parentId: requirement.id }));
  const baseline = await getChangeContext(actor, requirement.id);
  const covered = await createTestCase(actor, project.id, { title: "关联当前需求", status: "READY", steps: [{ action: "验证需求", expected: "覆盖当前基线" }], requirements: [{ workItemId: requirement.id, revisionId: baseline.baseRevision.id }] });
  for (const surface of [external, internal]) {
    const discovery = await codeMode.search(surface, { names: ["requirementChange.context", "testCase.get"] });
    const schema = discovery.contracts.find(tool => tool.name === "requirementChange.context")!.outputSchema as { properties: { impacts: { description?: string } } };
    assert.ok(schema.properties.impacts.description, "发现必须传递影响集合已归属源需求的领域语义");
    const raw = await surface.read("requirementChange.context", { projectId: project.id, workItemId: requirement.id }) as { workItemId: string; impacts: { kind: string; targetId: string }[] };
    assert.equal(raw.workItemId, requirement.id);
    assert.deepEqual(raw.impacts.filter(impact => impact.kind === "WORK_ITEM").map(impact => impact.targetId).sort(), affected.map(item => item.id).sort());
    assert.ok(raw.impacts.every(impact => impact.targetId !== requirement.id), "影响项ID指向目标，不是源需求");
    await assert.rejects(codeMode.execute(surface, { requestId: randomUUID(), input: { projectId: project.id, caseId: covered.id },
      code: 'const row=await api.call("testCase.get",input);return {coveredCases:(row.unlistedRevision?.requirements??[]).length};' }),
      { code: "SANDBOX_SCHEMA_FIELD_ERROR" }, "未知版本字段不得静默变成零覆盖");
    const count = await codeMode.execute(surface, { requestId: randomUUID(), input: { projectId: project.id, requirementId: requirement.id, caseIds: [covered.id, created.id] }, code: 'const context=await api.call("requirementChange.context",{projectId:input.projectId,workItemId:input.requirementId});const cases=await Promise.all(input.caseIds.map(caseId=>api.call("testCase.get",{projectId:input.projectId,caseId})));return {affectedTasks:context.impacts.filter(impact=>impact.kind==="WORK_ITEM").length,coveredCases:cases.filter(value=>value.revision.requirements.some(ref=>ref.workItemId===input.requirementId)).length};' });
    assert.deepEqual(count.result, { affectedTasks: 3, coveredCases: 1 });
    assert.equal(count.execution.incomplete, false);
    assert.ok(count.facts.some(fact => fact.toolName === "requirementChange.context" && fact.complete));
  }
  console.log("PASS Bearer与助手影响集合契约、源/目标ID与真实覆盖聚合一致");
  // Deterministic model transport; every capability, sandbox, recovery and final ACL read is real.
  // No requests reach an external model or the persistent demonstration database.
  const realFetch = globalThis.fetch;
  await putSettings({ "ai.chatBaseUrl": "https://1.1.1.1/v1", "ai.chatModel": "synthetic-code-recovery" });
  const input = { projectId: project.id, requirementId: requirement.id, caseIds: [covered.id, created.id] };
  const reads = 'const context=await api.call("requirementChange.context",{projectId:input.projectId,workItemId:input.requirementId});const cases=await Promise.all(input.caseIds.map(caseId=>api.call("testCase.get",{projectId:input.projectId,caseId})));';
  const aggregate = 'return {affectedTasks:context.impacts.filter(impact=>impact.kind==="WORK_ITEM").length,coveredCases:cases.filter(value=>value.revision.requirements.some(ref=>ref.workItemId===input.requirementId)).length};';
  const recoveryOutside = await createProject(actor, { key: `R${randomUUID().replaceAll("-", "").slice(0, 8).toUpperCase()}`, name: "恢复结果范围外项目" });
  try {
    for (const fault of ["const", "schema"] as const) for (const revoked of [false, true]) {
      let turn = 0, finalSeen = false;
      const deltas: string[] = [];
      let sharedContext: CodeExecutionContext | undefined;
      globalThis.fetch = (async (_url, init) => {
        const body = JSON.parse(String(init?.body)) as { tools?: unknown[]; messages: { role: string; content: string }[] };
        const replies = body.messages.filter(message => message.role === "tool").map(message => JSON.parse(message.content));
        turn++;
        if (turn === 2) assert.equal(replies.at(-1)?.error?.code, fault === "const" ? "SANDBOX_TYPE_ERROR" : "SANDBOX_SCHEMA_FIELD_ERROR", "真实沙箱必须产生一次错误并提供可复核失败事实");
        if (turn >= 3) assert.deepEqual(replies.at(-1)?.result, { affectedTasks: 3, coveredCases: 1 }, "恢复执行必须先得到正确聚合");
        if (turn >= 3) {
          finalSeen = true;
          if (revoked) await db.update(testCase).set({ projectId: recoveryOutside.id }).where(eq(testCase.id, covered.id));
        }
        const calls = turn === 1 ? [
          { name: "code_search", args: { names: ["requirementChange.context", "testCase.get"] } },
          { name: "code_execute", args: { input, code: reads + (fault === "const" ? "const count=cases.length;count=count;" + aggregate
            : 'return {affectedTasks:context.impacts.filter(impact=>impact.kind==="WORK_ITEM").length,coveredCases:cases.filter(value=>(value.unlistedRevision?.requirements??[]).some(ref=>ref.workItemId===input.requirementId)).length};') } },
        ] : turn === 2 ? [{ name: "code_execute", args: { input, code: reads + aggregate } }] : [];
        const delta = calls.length ? { tool_calls: calls.map((call, index) => ({ index, id: `recovery-${turn}-${index}`, type: "function", function: { name: call.name, arguments: JSON.stringify(call.args) } })) }
          : { content: '{"affectedTasks":3,"coveredCases":1}' };
        return new Response(`data: ${JSON.stringify({ choices: [{ delta }] })}\n\ndata: ${JSON.stringify({ choices: [], usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 } })}\n\ndata: [DONE]\n\n`, { headers: { "content-type": "text/event-stream" } });
      }) as typeof fetch;
      const result = chatRag(actor, { question: "统计需求变更影响任务和用例覆盖数量", projectIds: [project.id] }, [project.id], async () => { sharedContext = currentCodeContext() ?? sharedContext; },
        { toolMode: "code", emit: async event => { if (event.type === "delta") deltas.push(event.text); } });
      if (revoked) {
        await assert.rejects(result, error => !!error && typeof error === "object" && "code" in error && ["NOT_FOUND", "FORBIDDEN"].includes(String(error.code)));
        assert.deepEqual(deltas, [], "最终领域复核失败前不得流出答案");
      } else {
        const reply = await result;
        assert.equal(reply.ok, true);
        assert.deepEqual(JSON.parse(reply.answer!), { affectedTasks: 3, coveredCases: 1 });
        assert.equal(reply.evidence?.length, 6, "复核读取不得增长业务证据集合");
        assert.equal(reply.codeExecutions?.length, 2, "失败与恢复记录均保留");
        assert.equal(reply.usage?.complete, true);
        assert.ok(sharedContext && sharedContext.budget.used <= 32, "原始共享额度内完成所有执行、失败恢复和最终校验");
        console.log(JSON.stringify({ fault, recoveryBudget: sharedContext.budget.used, evidence: reply.evidence.length, providerTurns: turn }));
      }
      assert.equal(finalSeen, true, "必须到达最终模型返回后的真实权限检查");
      if (revoked) await db.update(testCase).set({ projectId: project.id }).where(eq(testCase.id, covered.id));
    }
    await db.update(testCase).set({ projectId: project.id }).where(eq(testCase.id, covered.id));
    console.log("PASS 真实chatRag脚本失败恢复、原32次预算、证据不递归增长、最终移动拒绝与零提前输出");
  } finally { globalThis.fetch = realFetch; }
  for (const title of ["分页计划甲", "分页计划乙", "分页计划丙"]) {
    await createTestPlan(actor, project.id, { title, build: "pagination-fixture", environment: "isolated", cases: [{ caseId: created.id, revisionId: created.currentRevisionId }] });
  }
  for (const surface of [external, internal]) {
    const executePage = (query: Record<string, CodeJson>) => codeMode.execute(surface, { requestId: randomUUID(),
      code: 'const page=await api.call("testPlan.list",input);return {returned:page.items.length,nextCursor:page.nextCursor,complete:true};', input: { projectId: project.id, ...query } });
    const firstPage = await executePage({ limit: 1 });
    assert.equal(firstPage.execution.incomplete, true, "真实游标后仍有页面，宿主不能被脚本的complete字段覆盖");
    const cursor = (firstPage.result as { nextCursor: number }).nextCursor;
    assert.ok(cursor);
    assert.ok(firstPage.facts.some(fact => fact.toolName === "testPlan.list" && !fact.complete && (fact.pagination as { nextCursor: unknown })?.nextCursor === cursor));
    const lastPage = await executePage({ before: cursor, limit: 50 });
    assert.equal((lastPage.result as { nextCursor: unknown }).nextCursor, null);
    assert.equal(lastPage.execution.incomplete, true, "只读取末页不能冒充完整集合");
    const completePage = await executePage({ limit: 50 });
    assert.equal((completePage.result as { returned: number }).returned, 3);
    assert.equal(completePage.execution.incomplete, false, "一次完整读取的宿主事实保持完整");
  }
  console.log("PASS Bearer与助手真实游标分页：首个部分页、末页和完整页由宿主标记覆盖范围");
  const access = { actor, projectIds: [project.id], check: async () => {} };
  const tool = ALL_TOOLS.find(tool => tool.name === "testCase.get")!;
  const parameters = { projectId: project.id, caseId: created.id };
  const current = await executeAssistantTool(access, tool, parameters);
  assert.equal((current.value as { title: string }).title, "需求覆盖用例");
  const reply = { scope: { projectIds: [project.id], projectCount: 1 }, evidence: [{ toolName: tool.name, projectId: project.id, resources: [], verificationReads: [{ toolName: tool.name, parameters }] }] } as unknown as RagChatResult;
  const context = new CodeExecutionContext(new CodeBudget(32));
  await withCodeContext(context, () => assertAssistantReplyReadable(actor, reply, [project.id]));
  assert.equal(context.budget.used, 1, "领域历史回读必须消耗一次共享预算");
  const outside = await createProject(actor, { key: `O${randomUUID().replaceAll("-", "").slice(0, 8).toUpperCase()}`, name: "范围外项目" });
  await db.update(testCase).set({ projectId: outside.id }).where(eq(testCase.id, created.id));
  await assert.rejects(assertAssistantReplyReadable(actor, reply, [project.id]), error => !!error && typeof error === "object" && "code" in error && ["NOT_FOUND", "FORBIDDEN"].includes(String(error.code)));
  console.log("PASS 真实质量读取、历史证据领域复核、共享预算及项目范围变化拒绝");
  let plan = await createTestPlan(actor, project.id, { title: "原请求读取覆盖", build: "read-coverage", environment: "isolated", cases: [{ caseId: covered.id, revisionId: covered.currentRevisionId }] });
  plan = await transitionTestPlan(actor, project.id, plan.id, { expectedVersion: plan.version, action: "START" });
  let run = await startTestRun(actor, project.id, plan.id, { planCaseId: plan.cases[0]!.id, source: "MANUAL" });
  run = await recordTestRun(actor, project.id, run.id, { expectedVersion: run.version, results: [{ stepIndex: 0, status: "FAILED", actual: "未通过", evidence: [] }] });
  run = await completeTestRun(actor, project.id, run.id, { expectedVersion: run.version });
  await createTestRunDefect(actor, project.id, run.id, { title: "读取覆盖回归缺陷" });
  // A distinct scenario gets its own real principal; retain production throttling.
  const [coverageMember] = await db.insert(member).values({ username: `coverage-${randomUUID()}`, email: `${randomUUID()}@test.invalid`, name: "原问题读取覆盖验收", passwordHash: "unused", status: "ACTIVE" }).returning();
  await db.insert(roleAssignment).values({ memberId: coverageMember!.id, roleId: admin!.id, scopeType: "ORG", scopeId: null });
  const coverageActor = (await loadActor(coverageMember!.id))!;
  try {
    for (const recover of [true, false]) {
      let turn = 0;
      let sharedContext: CodeExecutionContext | undefined;
      const expected = { failedCases: 1, linkedDefects: 1, passed: false };
      globalThis.fetch = (async (_url, init) => {
        const body = JSON.parse(String(init?.body)) as { messages: { role: string; content: string }[] };
        const execution = JSON.parse(body.messages.filter(message => message.role === "system").flatMap(message => message.content.split("\n\n")).find(content => content.startsWith('{"type":"assistant_execution_state"'))!);
        turn++;
        if (turn === 2 || turn === 3) assert.deepEqual(execution.code.requestReferences.unusedIds, [run.id], "报告正文已包含执行ID，但不能代替用户指定执行的读取输入");
        if (turn === 3) assert.ok(body.messages.at(-1)!.content.includes(run.id), "已有单次纠正准确指出原请求漏读引用");
        if (turn === 4) assert.deepEqual(execution.code.requestReferences.unusedIds, [], "实际执行读取成功后覆盖更新");
        const calls = turn === 1 ? [{ name: "code_execute", args: { input: { projectId: project.id, planId: plan.id },
          code: 'const report=await api.call("testPlan.report",input);return {failedCases:report.latestResults.FAILED,linkedDefects:report.cases.flatMap(row=>row.runs).flatMap(row=>row.defects).length,passed:report.passed};' } }]
          : turn === 3 && recover ? [{ name: "code_execute", args: { input: { projectId: project.id, runId: run.id }, code: 'const run=await api.call("testRun.get",input);return {status:run.status,linkedDefects:run.defects.length};' } }] : [];
        const delta = calls.length ? { tool_calls: calls.map((call, index) => ({ index, id: `coverage-${turn}-${index}`, type: "function", function: { name: call.name, arguments: JSON.stringify(call.args) } })) }
          : { content: !recover && turn === 3 ? "指定执行记录尚未单独核验。" : JSON.stringify(expected) };
        return new Response(`data: ${JSON.stringify({ choices: [{ delta }] })}\n\ndata: ${JSON.stringify({ choices: [], usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 } })}\n\ndata: [DONE]\n\n`, { headers: { "content-type": "text/event-stream" } });
      }) as typeof fetch;
      const result = await chatRag(coverageActor, { question: `读取测试计划${plan.id}的真实报告及执行${run.id}。统计最新失败用例数与关联缺陷数，并报告passed。`, projectIds: [project.id] }, [project.id], async () => { sharedContext = currentCodeContext() ?? sharedContext; }, { toolMode: "code" });
      assert.equal(result.ok, true);
      assert.equal(turn, recover ? 4 : 3, "原有纠正窗口只用一次，不能持续追加轮次");
      assert.deepEqual(result.evidence!.map(row => row.toolName), recover ? ["testPlan.report", "testRun.get"] : ["testPlan.report"], "只有原始业务读取进入证据和覆盖，最终ACL重放不增加它们");
      if (recover) assert.deepEqual(JSON.parse(result.answer!), expected);
      else assert.equal(result.answer, "指定执行记录尚未单独核验。");
      assert.equal(result.usage?.complete, true);
      assert.ok(sharedContext && sharedContext.budget.used <= 32);
      console.log(JSON.stringify({ readCoverageRecovery: recover, providerTurns: turn, calls: sharedContext.budget.used, evidence: result.evidence!.length }));
    }
    console.log("PASS 真实chatRag漏读报告/执行恢复、原问题引用反馈、单次纠正和原预算；汇总响应及ACL回读不能冒充读取覆盖");
    let outputTurn = 0;
    const outputDeltas: string[] = [];
    globalThis.fetch = (async (_url, init) => {
      const body = JSON.parse(String(init?.body)) as { messages: { role: string; content: string }[] };
      outputTurn++;
      if (outputTurn === 3) {
        assert.ok(body.messages.filter(message => message.role === "system").some(message => message.content.includes("上一轮没有返回最终业务正文")));
        assert.deepEqual(outputDeltas, [], "内部推理与空正文不得提前交付");
      }
      const calls = outputTurn === 1 ? [
        { name: "code_search", args: { names: ["testRun.get"] } },
        { name: "code_execute", args: { input: { projectId: project.id, runId: run.id }, code: 'const run=await api.call("testRun.get",input);return {status:run.status,linkedDefects:run.defects.length};' } },
      ] : [];
      const delta = calls.length ? { tool_calls: calls.map((call, index) => ({ index, id: `output-${index}`, type: "function", function: { name: call.name, arguments: JSON.stringify(call.args) } })) }
        : outputTurn === 2 ? { reasoning_content: "internal-only-diagnostic" } : { content: '{"status":"FAILED","linkedDefects":1}' };
      return new Response(`data: ${JSON.stringify({ choices: [{ delta, finish_reason: calls.length ? "tool_calls" : "stop" }] })}\n\ndata: ${JSON.stringify({ choices: [], usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 } })}\n\ndata: [DONE]\n\n`, { headers: { "content-type": "text/event-stream" } });
    }) as typeof fetch;
    const output = await chatRag(coverageActor, { question: `读取执行${run.id}，输出status和linkedDefects。`, projectIds: [project.id] }, [project.id], undefined,
      { toolMode: "code", emit: async event => { if (event.type === "delta") outputDeltas.push(event.text); } });
    assert.equal(output.ok, true);
    assert.deepEqual(JSON.parse(output.answer!), { status: "FAILED", linkedDefects: 1 });
    assert.equal(outputTurn, 3, "纠正只占原有轮次，不能自动重放业务操作");
    assert.equal(output.evidence!.length, 1);
    assert.equal(output.codeExecutions!.length, 1);
    assert.equal(output.usage!.attempts.length, 3);
    assert.equal(output.usage!.totalTokens, 45, "空正文与纠正的全部供应商计量都保留");
    assert.equal(output.usage!.complete, true);
    assert.deepEqual(outputDeltas, ['{"status":"FAILED","linkedDefects":1}']);
    console.log("PASS 真实chatRag只有内部推理的空正文经共享单次纠正恢复，业务不重放、最终ACL复核、全部计量与零提前输出");
  } finally { globalThis.fetch = realFetch; }
  const identityCase = await createTestCase(actor, project.id, { title: "共享缺陷身份边界", status: "READY", steps: [{ action: "验证共享缺陷", expected: "按工作项身份统计" }] });
  let identityPlan = await createTestPlan(actor, project.id, { title: "执行尝试与缺陷身份", build: "identity-build", environment: "isolated", cases: [
    { caseId: covered.id, revisionId: covered.currentRevisionId },
    { caseId: identityCase.id, revisionId: identityCase.currentRevisionId },
  ] });
  identityPlan = await transitionTestPlan(actor, project.id, identityPlan.id, { expectedVersion: identityPlan.version, action: "START" });
  const finish = async (entryId: string, status: "PASSED" | "FAILED", retestOf?: string) => {
    let attempt = await startTestRun(actor, project.id, identityPlan.id, { planCaseId: entryId, source: "MANUAL", ...(retestOf ? { retestOf, build: "identity-build", environment: "isolated" } : {}) });
    attempt = await recordTestRun(actor, project.id, attempt.id, { expectedVersion: attempt.version, results: [{ stepIndex: 0, status, actual: status, evidence: [] }] });
    return completeTestRun(actor, project.id, attempt.id, { expectedVersion: attempt.version });
  };
  const original = await finish(identityPlan.cases[0]!.id, "FAILED");
  const common = await createTestRunDefect(actor, project.id, original.id, { title: "跨用例与复测共享的缺陷" });
  const retest = await finish(identityPlan.cases[0]!.id, "PASSED", original.id);
  const other = await finish(identityPlan.cases[1]!.id, "FAILED");
  await linkTestRunDefect(actor, project.id, other.id, { defectId: common.defect.id });
  const distinct = await createTestRunDefect(actor, project.id, other.id, { title: "另一个独立缺陷" });
  const [identityMember] = await db.insert(member).values({ username: `identity-${randomUUID()}`, email: `${randomUUID()}@test.invalid`, name: "缺陷身份验收", passwordHash: "unused", status: "ACTIVE" }).returning();
  await db.insert(roleAssignment).values({ memberId: identityMember!.id, roleId: admin!.id, scopeType: "ORG", scopeId: null });
  const identityActor = (await loadActor(identityMember!.id))!;
  const identityBearer = await createToken(identityActor, { name: "缺陷身份", tier: "READ_ONLY", projectWhitelist: [project.id] });
  const identityToken = (await authenticateToken(identityBearer.token, "127.0.0.1"))!;
  const identityExternal = await tokenCodeAccess({ actor: identityToken.actor, token: identityToken.ctx }, ALL_TOOLS);
  const identityInternal = await assistantCodeAccess({ actor: identityActor, projectIds: [project.id], check: async () => {} }, { namespace: randomUUID(), tools: ALL_TOOLS });
  for (const surface of [identityExternal, identityInternal]) {
    const found = await codeMode.search(surface, { names: ["testPlan.report", "testRun.get"] });
    assert.ok(JSON.stringify(found.contracts).includes("按id去重"), "两入口发现相同的领域身份语义");
    const report = await surface.read("testPlan.report", { projectId: project.id, planId: identityPlan.id }) as unknown as TestPlanReport;
    const detail = await surface.read("testRun.get", { projectId: project.id, runId: other.id }) as unknown as TestRunDetail;
    assert.deepEqual(report.cases[0]!.runs.map(row => row.id), [original.id, retest.id], "全部尝试升序，最后一项是最新执行");
    assert.equal(report.cases[0]!.latestStatus, "PASSED");
    assert.equal(report.cases[0]!.runs[1]!.defects[0]!.id, common.defect.id);
    assert.equal(report.cases[0]!.runs[1]!.defects[0]!.inherited, true, "复测继承同一缺陷工作项身份");
    assert.deepEqual(report.cases[1]!.runs[0]!.defects, detail.defects, "报告嵌入执行与独立详情共享同一缺陷引用");
    assert.deepEqual(new Set(detail.defects.map(ref => ref.id)), new Set([common.defect.id, distinct.defect.id]));
    const result = await codeMode.execute(surface, { requestId: randomUUID(), input: { projectId: project.id, planId: identityPlan.id, runId: other.id },
      code: 'const report=await api.call("testPlan.report",{projectId:input.projectId,planId:input.planId});const run=await api.call("testRun.get",{projectId:input.projectId,runId:input.runId});const refs=[...report.cases.flatMap(row=>row.runs).flatMap(row=>row.defects),...run.defects];return {latestFailedCases:report.latestResults.FAILED,historicalFailedAttempts:report.allAttempts.FAILED,totalAttempts:report.totalAttempts,rawReferences:refs.length,uniqueDefects:new Set(refs.map(ref=>ref.id)).size};' });
    assert.deepEqual(result.result, { latestFailedCases: 1, historicalFailedAttempts: 2, totalAttempts: 3, rawReferences: 6, uniqueDefects: 2 });
    assert.equal(result.execution.incomplete, false);
  }
  console.log("PASS Bearer与助手真实报告/详情重复引用、跨用例同缺陷、复测继承、不同缺陷不误合并及最新用例/历史尝试区分");
  const realTimeout = AbortSignal.timeout.bind(AbortSignal);
  for (const toolMode of ["tools", "code"] as const) {
    const planning = new AbortController();
    const deltas: string[] = [];
    let requests = 0;
    AbortSignal.timeout = ms => ms === 105000 ? planning.signal : realTimeout(ms);
    try {
      globalThis.fetch = (async (_url, init) => {
        requests++;
        const body = JSON.parse(String(init?.body)) as { tools?: unknown[] };
        if (requests === 2) {
          assert.ok(body.tools?.length, "第二次请求仍处于工具规划");
          planning.abort(new DOMException("synthetic planning expiry", "TimeoutError"));
          throw planning.signal.reason;
        }
        if (requests === 3) assert.equal(body.tools, undefined, "到期后直接无工具回答，不重入已过期规划");
        const name = toolMode === "code" ? "code_execute" : "testRun_get";
        const args = toolMode === "code" ? { input: { projectId: project.id, runId: other.id }, code: 'const run=await api.call("testRun.get",input);return {status:run.status};' } : { projectId: project.id, runId: other.id };
        const delta = requests === 1 ? { tool_calls: [{ index: 0, id: "planning-expiry", type: "function", function: { name, arguments: JSON.stringify(args) } }] }
          : { content: '{"status":"FAILED"}' };
        return new Response(`data: ${JSON.stringify({ choices: [{ delta, finish_reason: requests === 1 ? "tool_calls" : "stop" }] })}\n\ndata: ${JSON.stringify({ choices: [], usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 } })}\n\ndata: [DONE]\n\n`, { headers: { "content-type": "text/event-stream" } });
      }) as typeof fetch;
      const reply = await chatRag(identityActor, { question: `读取执行${other.id}，输出status。`, projectIds: [project.id] }, [project.id], undefined,
        { toolMode, emit: async event => { if (event.type === "delta") deltas.push(event.text); } });
      assert.equal(reply.ok, true);
      assert.deepEqual(JSON.parse(reply.answer!), { status: "FAILED" });
      assert.equal(requests, 3);
      assert.equal(reply.usage!.attempts.length, requests, "每个实际发出的请求保留一个计量尝试，取消前置检查不制造尝试");
      assert.deepEqual(reply.usage!.attempts.map(attempt => attempt.outcome), ["completed", "failed", "completed"]);
      assert.equal(reply.usage!.totalTokens, 30);
      assert.equal(reply.usage!.complete, false, "真实发出但未获得usage的超时请求仍未知，不填零");
      assert.equal(reply.evidence!.length, 1, "到期不重放已完成读取");
      assert.equal(deltas.join(""), '{"status":"FAILED"}');
    } finally { globalThis.fetch = realFetch; AbortSignal.timeout = realTimeout; }
  }
  console.log("PASS 两模式真实chatRag规划到期直接最终回答、不再纠正规划、不重放读取、实际请求与计量一一对应且超时usage保持未知");
} finally { await sql.end(); }

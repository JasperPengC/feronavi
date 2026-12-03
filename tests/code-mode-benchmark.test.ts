// @vitest-environment node
import { expect, it } from "vitest";
import { deliverBenchmarkAnswer, benchmarkReadsFromHostReply, benchmarkRunDisposition, benchmarkTransportError, benchmarkToolName, isBenchmarkTransportFailure, observeBenchmarkStream, parseBenchmarkAnswer, planBenchmarkPairs, readBenchmarkRateLimit, runBenchmarkPairs, summarizeBenchmarkSkips, summarizeBenchmarkUsage, summarizeCodeBenchmark, validateBenchmarkCreation, type BenchmarkRow } from "../scripts/support/code-mode-benchmark.ts";
import { emptyUsageAttempt, summarizeAssistantUsage } from "../src/shared/assistant-usage.ts";
import { benchmarkCalculationShape, benchmarkScalarResult } from "../scripts/support/code-mode-script-diagnostic.ts";
import * as benchmark from "../scripts/support/code-mode-benchmark.ts";

it("外部 Code 客户端在第一轮模型请求前提供 MCP 返回的完整契约", async () => {
  const id = "aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee";
  const contract = { name: "testCase.get", kind: "read", inputSchema: { required: ["caseId"] }, outputSchema: { properties: { revision: {} } } };
  const initialDiscovery = await benchmark.readBenchmarkCodeDiscovery(`读取用例${id}的需求版本引用`, async query => {
    expect(query).toBe("读取用例 的需求版本引用");
    return { structuredContent: { candidates: [{ name: contract.name }], contracts: [contract] } };
  });
  expect(initialDiscovery?.role).toBe("system");
  expect(JSON.parse(initialDiscovery?.content ?? "")).toMatchObject({ type: "assistant_code_discovery", contracts: [contract] });
  await expect(benchmark.readBenchmarkCodeDiscovery("读取用例", async () => ({ isError: true, structuredContent: { error: "FORBIDDEN", contracts: [contract] } }))).resolves.toBeNull();
});

it("客户端只执行已声明名称，目录外调用返回可纠正错误而不猜测执行目标", () => {
  const names = new Map([["workitem_create", "workitem.create"], ["code_execute", "code.execute"]]);
  expect(benchmarkToolName("workitem_create", names)).toEqual({ name: "workitem.create" });
  const original = benchmarkToolName("workitem.create", names);
  expect(original).toMatchObject({ name: null, error: { code: "NOT_FOUND" }, diagnostic: { code: "NOT_FOUND", catalogueMatches: ["workitem.create"] } });
  expect(benchmarkToolName("workitem_createworkitem_create", names)).toMatchObject({ name: null, error: { code: "NOT_FOUND" }, diagnostic: { catalogueMatches: ["workitem.create"] } });
  const unknown = benchmarkToolName("credential-private", names);
  expect(unknown).toMatchObject({ name: null, diagnostic: { catalogueMatches: [] } });
  expect(JSON.stringify(unknown)).not.toContain("credential-private");
  expect(unknown.diagnostic?.nameHash).toMatch(/^[a-f0-9]{64}$/u);
});

it("外部业务验收将已注册的RAG或系统入口拒绝为客户端范围错误，保留具体工具而不执行", () => {
  const names = new Map([["rag_conversation_create", "rag.conversation.create"], ["agent_run", "agent.run"], ["system_backup", "system.backup"], ["workitem_create", "workitem.create"]]);
  for (const alias of ["rag_conversation_create", "agent_run", "system_backup"]) {
    expect(benchmarkToolName(alias, names)).toMatchObject({ name: null, error: { code: "BENCHMARK_TOOL_BLOCKED" }, diagnostic: { code: "BENCHMARK_TOOL_BLOCKED", toolName: names.get(alias) } });
  }
  expect(benchmarkToolName("workitem_create", names)).toEqual({ name: "workitem.create" });
});

it("影响计算诊断区分目标ID与源需求及公开类型枚举，仍隐藏业务字面量", () => {
  const encoded = JSON.stringify(benchmarkCalculationShape('return context.impacts.filter(impact => impact.kind === "WORK_ITEM" && impact.targetId === input.requirementId && impact.privateField === "private-business").length;'));
  expect(encoded).toContain('"field":"targetId"');
  expect(encoded).toContain('"enum":"WORK_ITEM"');
  expect(encoded).not.toMatch(/private|business/u);
});
it("计算诊断保留数组计算关系，源码标识符、字面量和无关结果保持私有", () => {
  const shape = benchmarkCalculationShape('const privateSecret = "credential-private"; const privateFlags = cases.map(privateCase => privateCase.revision.requirements.filter(privateRef => privateRef.workItemId === input.workItemId)); return { coveredCases: privateFlags.length };');
  expect(JSON.stringify(shape)).toContain('"map"');
  expect(JSON.stringify(shape)).toContain('"filter"');
  expect(JSON.stringify(shape)).toContain('"length"');
  expect(JSON.stringify(shape)).not.toMatch(/private|credential|cases/u);
  expect(benchmarkScalarResult({ coveredCases: 2, body: "credential-private", total: Infinity, nested: { id: "private" } }, ["coveredCases", "total", "body", "nested"])).toEqual({ coveredCases: 2 });
  expect(benchmarkScalarResult({ result: { coveredCases: 2 } }, ["coveredCases"])).toEqual({});
  const wide = benchmarkCalculationShape(`return [${"1,".repeat(10_000)}0];`);
  expect(JSON.stringify(wide).length).toBeLessThan(48_000);
});

it("流诊断区分超时、供应商断流和正常完成，只保存有界计数", async () => {
  const privateFrame = 'data: {"id":"credential-private","choices":[{"delta":{"reasoning_content":"private-reasoning"}}]}\n\n';
  const controller = new AbortController();
  const aborted = observeBenchmarkStream(new Response(privateFrame), controller.signal);
  const reader = aborted.response.body!.getReader();
  await reader.read(); controller.abort(new DOMException("private-url", "TimeoutError"));
  await reader.cancel();
  expect(aborted.record).toMatchObject({ termination: "aborted", abortType: "TimeoutError", doneMarker: false, frames: 1, reasoningCharacters: 17, transportBytes: Buffer.byteLength(privateFrame) });
  expect(JSON.stringify(aborted.record)).not.toMatch(/private|credential|url/u);
  const closed = observeBenchmarkStream(new Response(privateFrame));
  await closed.response.text();
  expect(closed.record.termination).toBe("closed-without-done");
  const completed = observeBenchmarkStream(new Response(privateFrame + "data: [DONE]\n\n"));
  await completed.response.text();
  expect(completed.record).toMatchObject({ termination: "completed", doneMarker: true, streamClosed: true });
  expect(completed.record.elapsedMs).toBeGreaterThanOrEqual(0);
});
it("底层读取失败有明确诊断，消费者取消不冒充供应商已关闭", async () => {
  const errored = observeBenchmarkStream(new Response(new ReadableStream({ pull() { throw new TypeError("private-provider-url"); } })));
  await expect(errored.response.text()).rejects.toThrow("private-provider-url");
  expect(errored.record).toMatchObject({ termination: "stream-error", errorType: "TypeError", streamClosed: false });
  expect(JSON.stringify(errored.record)).not.toContain("private-provider-url");
  const cancelled = observeBenchmarkStream(new Response("data: [DONE]\n\n"));
  const reader = cancelled.response.body!.getReader(); await reader.read(); await reader.cancel();
  expect(cancelled.record).toMatchObject({ termination: "completed", streamClosed: false });
});
it("供应商限流只保留白名单提示，凭据、请求ID和原始消息不能进入基准报告", async () => {
  const result = await readBenchmarkRateLimit(new Response(JSON.stringify({ error: { code: "insufficient_quota", message: "insufficient balance credential-private request-private" } }), { status: 429, headers: { "retry-after": "180", "x-request-id": "request-private", "x-ratelimit-remaining-tokens": "0", "x-ratelimit-reset-tokens": "credential-private" } }));
  expect(result).toMatchObject({ status: 429, headers: { "retry-after": "180", "x-ratelimit-remaining-tokens": "0" }, code: "insufficient_quota", classes: ["billingOrQuota"], bodyParsed: true });
  expect(JSON.stringify(result)).not.toMatch(/credential-private|request-private/u);
  const oversized = await readBenchmarkRateLimit(new Response("private".repeat(5000), { status: 429 }));
  expect(oversized).toMatchObject({ bodyLimited: true, bodyParsed: false });
});
const reads = ["workitem.list", "requirementChange.context", "testCase.get", "testCase.get", "testPlan.report", "testRun.get", "workitem.get", "workitem.get"].map((toolName, index) => ({ toolName, phase: "read", success: true, afterConfirmation: true, identity: String(index) }));
const row = (mode: "tools" | "code", group = 0): BenchmarkRow => ({ surface: "assistant", scenario: "coverage", group, mode, model: "same-model", fixtureHash: "same-fixture", correct: true, reads, cacheClass: "uncached", elapsedMs: 100, confirmationMs: 0, usage: { complete: true, inputTokens: mode === "tools" ? 90 : 40, outputTokens: 10, totalTokens: mode === "tools" ? 100 : 50 } });
const interruptedRun = () => ({ correct: false, usageComplete: true, runFailed: true, blockingFailure: false, rateLimited: false,
  attempts: [emptyUsageAttempt()], observations: [{ transportError: "TypeError" }] });
it("终态连接失败可跳过整对，成功轮次计量完整也不能把失败任务算通过", () => {
  expect(benchmarkRunDisposition(interruptedRun())).toBe("skip-transport");
  expect(benchmarkRunDisposition({ ...interruptedRun(), correct: true, runFailed: false })).toBe("pass");
});
it.each([408, 500, 502, 503, 504])("终态HTTP%s仅跳过当前配对", status => {
  expect(benchmarkRunDisposition({ ...interruptedRun(), observations: [{ status }] })).toBe("skip-transport");
});
it("成功请求后的业务错误、成功计量缺失和权限故障不能用早先网络错误掩盖", () => {
  const attempts = [emptyUsageAttempt(), { ...emptyUsageAttempt(), outcome: "completed" as const }];
  const observations = [{ transportError: "TypeError" }, { status: 200 }];
  expect(benchmarkRunDisposition({ ...interruptedRun(), attempts, observations })).toBe("stop");
  expect(benchmarkRunDisposition({ ...interruptedRun(), correct: true, runFailed: false, usageComplete: false })).toBe("stop");
  expect(benchmarkRunDisposition({ ...interruptedRun(), blockingFailure: true })).toBe("stop");
  expect(benchmarkRunDisposition({ ...interruptedRun(), runFailed: false })).toBe("stop");
});
it("限流与没有逐尝试证据的失败必须停止，不能进入跳过通道", () => {
  expect(benchmarkRunDisposition({ ...interruptedRun(), observations: [{ status: 429 }] })).toBe("stop");
  expect(benchmarkRunDisposition({ ...interruptedRun(), rateLimited: true })).toBe("stop");
  expect(benchmarkRunDisposition({ ...interruptedRun(), observations: [] })).toBe("stop");
  expect(benchmarkRunDisposition({ ...interruptedRun(), attempts: [] })).toBe("stop");
  expect(benchmarkRunDisposition({ ...interruptedRun(), observations: [{ transportError: "other" }] })).toBe("stop");
});
it("取消、整轮期限耗尽及已成功请求的计量缺失不能被最终网络错误掩盖", () => {
  expect(benchmarkRunDisposition({ ...interruptedRun(), cancelled: true })).toBe("stop");
  const attempts = [{ ...emptyUsageAttempt(), outcome: "completed" as const }, emptyUsageAttempt()];
  expect(benchmarkRunDisposition({ ...interruptedRun(), attempts, observations: [{ status: 200 }, { transportError: "TypeError" }] })).toBe("stop");
});
const createdParent = { id: "parent", title: "基准父任务", type: "TASK", parentId: null };
const createdChild = { id: "child", title: "基准子任务", type: "SUBTASK", parentId: "parent" };
it("创建场景传输中断只保留空或合法部分写入，不误判为业务错误或自动重放", () => {
  for (const items of [[], [createdParent], [createdParent, createdChild]]) {
    const validation = validateBenchmarkCreation(items, false);
    expect(validation.blockingFailure).toBe(false);
    expect(benchmarkRunDisposition({ ...interruptedRun(), blockingFailure: validation.blockingFailure })).toBe("skip-transport");
  }
  expect(validateBenchmarkCreation([createdParent], false)).toMatchObject({ complete: false, partial: true, itemCount: 1 });
  expect(validateBenchmarkCreation([createdParent, createdChild], true)).toMatchObject({ complete: true, blockingFailure: false });
});
it("创建场景正常返回却缺对象，或出现重复、错误类型及错误关联都必须停止", () => {
  expect(validateBenchmarkCreation([createdParent], true).blockingFailure).toBe(true);
  for (const items of [
    [createdParent, { ...createdParent, id: "duplicate" }],
    [{ ...createdParent, type: "BUG" }],
    [createdParent, { ...createdChild, parentId: "wrong" }],
    [createdParent, { ...createdChild, type: "TASK" }],
    [createdChild],
    [{ ...createdParent, title: "unexpected" }],
  ]) expect(validateBenchmarkCreation(items, false).blockingFailure).toBe(true);
});
it("跳过统计保留已付费伙伴，区分未调用伙伴，后续完整配对仍可比较", () => {
  const skipped = { ...row("tools"), correct: false, disposition: "skip-transport" as const };
  const records = [skipped, row("tools", 1), row("code", 1), row("tools", 2), { ...row("code", 2), correct: false, disposition: "skip-transport" as const }];
  expect(summarizeBenchmarkSkips(records)).toEqual({ policy: "skip-terminal-transport-pair-v1", skippedArms: 2, excludedPairs: 2, unattemptedPartners: 1,
    pairs: [{ surface: "assistant", scenario: "coverage", group: 0, attemptedModes: ["tools"], unattemptedModes: ["code"] }, { surface: "assistant", scenario: "coverage", group: 2, attemptedModes: ["tools", "code"], unattemptedModes: [] }] });
  const summary = summarizeCodeBenchmark(records);
  expect(summary.pairs.map(pair => pair.comparable)).toEqual([false, true, false]);
  expect(summary.savingsMeasurementComplete).toBe(false);
});
it("带有跳过或停止标记的记录即使correct误设为true也不能成为有效配对", () => {
  for (const disposition of ["skip-transport", "stop"] as const) {
    expect(summarizeCodeBenchmark([row("tools"), { ...row("code"), disposition }]).pairs[0]?.comparable).toBe(false);
  }
});
it("单模式诊断不会把未安排的模式误报为跳过的伙伴", () => {
  const skipped = { ...row("tools"), plannedModes: ["tools"] as const, correct: false, disposition: "skip-transport" as const };
  expect(summarizeBenchmarkSkips([skipped])).toMatchObject({ excludedPairs: 1, unattemptedPartners: 0, pairs: [{ attemptedModes: ["tools"], unattemptedModes: [] }] });
});
it("连接诊断只保存有界错误类型和代码，不保存地址、请求或密钥", () => {
  const error = new TypeError("https://private.example/key-secret", { cause: { name: "Error", code: "ECONNRESET", message: "key-secret", cause: { name: "Error", code: "private-secret" } } });
  const safe = benchmarkTransportError(error);
  expect(safe).toMatchObject({ type: "TypeError", cause: { type: "Error", code: "ECONNRESET", cause: { type: "Error" } } });
  expect(JSON.stringify(safe)).not.toMatch(/private|secret|https/u);
  const circular = Object.assign(new Error("private"), { cause: undefined as unknown }); circular.cause = circular;
  expect(JSON.stringify(benchmarkTransportError(circular)).length).toBeLessThan(200);
});
const scheduledPair = (group: number) => ({ group, modes: (group % 2 ? ["code", "tools"] : ["tools", "code"]) as ("tools" | "code")[] });
it("平台外部Agent的全部场景先验收，内置RAG助手全部放到最后且维持交叉模式顺序", () => {
  const schedule = planBenchmarkPairs({ groups: 5 });
  expect(schedule).toHaveLength(50);
  expect(schedule.slice(0, 25).every(pair => pair.surface === "external")).toBe(true);
  expect(schedule.slice(25).every(pair => pair.surface === "assistant")).toBe(true);
  expect([...new Set(schedule.slice(0, 25).map(pair => pair.scenario))]).toEqual(["coverage", "failures", "create", "progress", "simple"]);
  expect(schedule[0]).toMatchObject({ group: 0, modes: ["tools", "code"] });
  expect(schedule[1]).toMatchObject({ group: 1, modes: ["code", "tools"] });
});
it("外部平台可独立安排完整50条，内置助手和指定单场景也可单独安排", () => {
  const external = planBenchmarkPairs({ groups: 5, surface: "external" });
  expect(external).toHaveLength(25);
  expect(external.every(pair => pair.surface === "external" && pair.modes.length === 2)).toBe(true);
  const assistant = planBenchmarkPairs({ groups: 1, surface: "assistant", scenario: "create", mode: "code" });
  expect(assistant).toEqual([{ surface: "assistant", scenario: "create", group: 0, modes: ["code"] }]);
});
it("错误的验收选择在计划阶段就报错，不创建空批次或发起模型请求", () => {
  for (const options of [{ groups: 0 }, { groups: 6 }, { groups: 1, surface: "typo" }, { groups: 1, scenario: "typo" }, { groups: 1, mode: "typo" }]) {
    expect(() => planBenchmarkPairs(options)).toThrow();
  }
});
it("真实调度跳过失败配对的未调用伙伴，并保持后续预定顺序且不自动补样", async () => {
  const calls: string[] = [];
  await runBenchmarkPairs([0, 1, 2].map(scheduledPair), async (pair, mode) => {
    calls.push(`${pair.group}/${mode}`);
    return pair.group === 0 ? "skip-transport" : "pass";
  });
  expect(calls).toEqual(["0/tools", "1/code", "1/tools", "2/tools", "2/code"]);
});
it("连续三组网络失败时熔断，不在故障期间继续消耗后续模型费用", async () => {
  const calls: number[] = [];
  await expect(runBenchmarkPairs([0, 1, 2, 3].map(scheduledPair), async pair => { calls.push(pair.group); return "skip-transport"; })).rejects.toThrow("连续3组");
  expect(calls).toEqual([0, 1, 2]);
});
it("没有计划调用的空配对不能重置连续传输失败计数", async () => {
  const calls: number[] = [];
  await expect(runBenchmarkPairs([scheduledPair(0), scheduledPair(1), { group: 2, modes: [] }, scheduledPair(3), scheduledPair(4)], async pair => {
    calls.push(pair.group); return "skip-transport";
  })).rejects.toThrow("连续3组");
  expect(calls).toEqual([0, 1, 3]);
});
it("完整成功配对清除连续故障计数，业务错误立即停止", async () => {
  const calls: number[] = [];
  await runBenchmarkPairs([0, 1, 2, 3, 4].map(scheduledPair), async pair => {
    calls.push(pair.group); return pair.group === 2 ? "pass" : "skip-transport";
  });
  expect(calls).toEqual([0, 1, 2, 2, 3, 4]);
  const stopped: number[] = [];
  await expect(runBenchmarkPairs([0, 1].map(scheduledPair), async pair => { stopped.push(pair.group); return "stop"; })).rejects.toThrow("业务");
  expect(stopped).toEqual([0]);
});
it("效率排除明确网络失败，保留全量成本未知与所有成功模型轮次", () => {
  const attempts = [
    { ...emptyUsageAttempt(), inputTokens: 90, outputTokens: 10, totalTokens: 100, cachedInputTokens: 0, outcome: "completed" as const },
    emptyUsageAttempt(),
    { ...emptyUsageAttempt(), inputTokens: 35, outputTokens: 15, totalTokens: 50, cachedInputTokens: 0, outcome: "completed" as const },
  ];
  const report = summarizeBenchmarkUsage(attempts, [1]);
  expect(report.efficiencyUsage).toMatchObject({ complete: true, inputTokens: 125, outputTokens: 25, totalTokens: 150 });
  expect(report.stability).toMatchObject({ attempts: 3, failedAttempts: 1, excludedTransportAttempts: 1, unknownUsageAttempts: 1, excludedKnownTokens: null, allAttemptsUsageComplete: false });
  expect(summarizeAssistantUsage(attempts).complete).toBe(false);
});
it("只有实际网络或临时HTTP故障可排除，响应格式及长度错误保留", () => {
  expect(isBenchmarkTransportFailure({ transportError: "TypeError" })).toBe(true);
  expect(isBenchmarkTransportFailure({ status: 503 })).toBe(true);
  expect(isBenchmarkTransportFailure({ status: 400 })).toBe(false);
  expect(isBenchmarkTransportFailure({ stream: { doneMarker: false, streamClosed: true, malformedFrames: 0, finishReason: null, transportBytes: 200, errorType: null, termination: "consumer-cancelled" } })).toBe(true);
  for (const stream of [
    { doneMarker: true, streamClosed: true, malformedFrames: 0, finishReason: "stop", transportBytes: 200, errorType: null, termination: "completed" },
    { doneMarker: false, streamClosed: true, malformedFrames: 1, finishReason: null, transportBytes: 200, errorType: null, termination: "consumer-cancelled" },
    { doneMarker: false, streamClosed: false, malformedFrames: 0, finishReason: "length", transportBytes: 200, errorType: null, termination: "consumer-cancelled" },
    { doneMarker: false, streamClosed: false, malformedFrames: 0, finishReason: null, transportBytes: 200, errorType: null, termination: "consumer-cancelled" },
  ]) expect(isBenchmarkTransportFailure({ stream })).toBe(false);
});
it("模型纠错、长度失败与未分类失败不作为网络开销删除", () => {
  const failed = { ...emptyUsageAttempt(), inputTokens: 70, outputTokens: 30, totalTokens: 100, cachedInputTokens: 0 };
  const correction = { ...failed, inputTokens: 30, outputTokens: 20, totalTokens: 50, outcome: "completed" as const };
  expect(summarizeBenchmarkUsage([failed, correction], []).efficiencyUsage).toMatchObject({ complete: true, totalTokens: 150 });
  expect(summarizeBenchmarkUsage([emptyUsageAttempt(), correction], []).efficiencyUsage.complete).toBe(false);
  expect(summarizeBenchmarkUsage([emptyUsageAttempt()], [0]).efficiencyUsage).toMatchObject({ complete: false, totalTokens: null });
  expect(() => summarizeBenchmarkUsage([correction], [0])).toThrow();
});
it("模式配对使用成功流程累计Token，全量重试成本继续保留", () => {
  const attempts = [emptyUsageAttempt(), { ...emptyUsageAttempt(), inputTokens: 90, outputTokens: 10, totalTokens: 100, cachedInputTokens: 0, outcome: "completed" as const }];
  const efficiency = summarizeBenchmarkUsage(attempts, [0]);
  const report = summarizeCodeBenchmark([{ ...row("tools"), usage: summarizeAssistantUsage(attempts), ...efficiency }, row("code")]);
  expect(report.pairs[0]).toMatchObject({ comparable: true, savingsPercent: 50, toolsTokens: 100, codeTokens: 50 });
  expect(report.groups[0]).toMatchObject({ incompleteUsage: 0, failedAttempts: 1, excludedTransportAttempts: 1, unknownUsageAttempts: 1 });
});
it("从宿主真实回复提取对象身份，错误、写回执和模型同名字段不能制造读取证据", () => {
  const tool = { name: "testCase.get", kind: "read" as const };
  const a = benchmarkReadsFromHostReply(tool, { id: "case-a", projectId: "project" }, false);
  const b = benchmarkReadsFromHostReply(tool, { id: "case-b", projectId: "project" }, false);
  expect(a[0]).toMatchObject({ toolName: "testCase.get", success: true, phase: "read", afterConfirmation: false });
  expect(a[0]?.identity).toBeTruthy();
  expect(a[0]?.identity).not.toBe(b[0]?.identity);
  expect(benchmarkReadsFromHostReply(tool, { error: "forbidden", id: "case-a" }, false)).toEqual([]);
  expect(benchmarkReadsFromHostReply({ name: "testCase.create", kind: "write" }, { id: "case-a" }, true)).toEqual([]);
  const fact = { toolName: "testCase.get", phase: "read", bytes: 42, parametersHash: "hash" };
  expect(benchmarkReadsFromHostReply({ name: "code.execute", kind: "code" }, { facts: [fact, { ...fact, error: { code: "FORBIDDEN" } }], result: { facts: [{ ...fact, parametersHash: "forged" }] } }, true)).toEqual([
    { toolName: "testCase.get", phase: "read", success: true, afterConfirmation: true, identity: "hash" },
  ]);
});
it("覆盖统计必须读取两个不同用例，重复读取一个用例或缺失身份不能冒充完整核验", () => {
  const impact = { toolName: "requirementChange.context", phase: "read", success: true, afterConfirmation: false };
  const readCase = { toolName: "testCase.get", phase: "read", success: true, afterConfirmation: false, identity: "case-a" };
  for (const cases of [[readCase], [readCase, readCase], [readCase, { ...readCase, identity: undefined }], [readCase, { ...readCase, identity: "case-b", success: false }]]) {
    expect(summarizeCodeBenchmark([row("tools"), { ...row("code"), reads: [impact, ...cases] }]).pairs[0]?.comparable).toBe(false);
  }
  expect(summarizeCodeBenchmark([row("tools"), { ...row("code"), reads: [impact, readCase, { ...readCase, identity: "case-b" }] }]).pairs[0]?.comparable).toBe(true);
});
it("无关读取不能替代场景要求的报告与覆盖事实，未知缓存不能假设冷热相同", () => {
  expect(summarizeCodeBenchmark([{ ...row("tools"), cacheClass: "unknown" }, { ...row("code"), cacheClass: "unknown" }]).pairs[0]?.comparable).toBe(false);
  for (const scenario of ["coverage", "failures"] as const) {
    expect(summarizeCodeBenchmark([{ ...row("tools"), scenario }, { ...row("code"), scenario, reads: [{ toolName: "workitem.list", phase: "read", success: true, afterConfirmation: false }] }]).pairs[0]?.comparable).toBe(false);
  }
  expect(summarizeCodeBenchmark([{ ...row("tools"), scenario: "create" }, { ...row("code"), scenario: "create", reads: [{ toolName: "workitem.get", phase: "read", success: true, afterConfirmation: true, identity: "same" }, { toolName: "workitem.get", phase: "read", success: true, afterConfirmation: true, identity: "same" }] }]).pairs[0]?.comparable).toBe(false);
});
it("搜索、失败调用与提交回执不能充当真实业务读取", () => {
  for (const reads of [[], [{ toolName: "code.search", phase: "read", success: true, afterConfirmation: false }], [{ toolName: "workitem.get", phase: "read", success: false, afterConfirmation: false }], [{ toolName: "workitem.create", phase: "commit", success: true, afterConfirmation: true }]]) {
    const report = summarizeCodeBenchmark([row("tools"), { ...row("code"), reads }]);
    expect(report.pairs[0]?.comparable).toBe(false);
  }
});
it("创建场景必须确认后通过详情或子项读取核对关系", () => {
  const tools = { ...row("tools"), scenario: "create" as const };
  for (const reads of [[{ toolName: "workitem.get", phase: "read", success: true, afterConfirmation: false }], [{ toolName: "workitem.list", phase: "read", success: true, afterConfirmation: true }], [{ toolName: "workitem.get", phase: "verify", success: true, afterConfirmation: true }]]) {
    expect(summarizeCodeBenchmark([tools, { ...row("code"), scenario: "create", reads }]).pairs[0]?.comparable).toBe(false);
  }
  expect(summarizeCodeBenchmark([tools, { ...row("code"), scenario: "create", reads: [{ toolName: "workitem.children", phase: "read", success: true, afterConfirmation: true }] }]).pairs[0]?.comparable).toBe(true);
});
it("只解析安全的最终统计对象，非JSON引号格式单列但不否定正确事实", () => {
  expect(parseBenchmarkAnswer('说明\n{"affectedTasks":3,"coveredCases":1}')).toEqual({ value: { affectedTasks: 3, coveredCases: 1 }, format: "json" });
  expect(parseBenchmarkAnswer("{'affectedTasks':3,'coveredCases':1}")).toEqual({ value: { affectedTasks: 3, coveredCases: 1 }, format: "single-quoted-keys" });
  expect(parseBenchmarkAnswer("{'total': process.exit()}" )).toEqual({ value: null, format: "invalid" });
  expect(parseBenchmarkAnswer('{"affectedTasks":3,"coveredCases":1,"dataNote":"实时读取"}')).toEqual({ value: { affectedTasks: 3, coveredCases: 1, dataNote: "实时读取" }, format: "json" });
  expect(parseBenchmarkAnswer('{"total":5}\n{"time":"now","data":"source"}', ["total"])).toEqual({ value: { total: 5 }, format: "json-with-trailing-metadata" });
  expect(parseBenchmarkAnswer('{"total":5}\n{"total":4}', ["total"]).value).toEqual({ total: 4 });
  expect(parseBenchmarkAnswer('{"total":5,"dataNote":"value } { text"}', ["total"]).value).toEqual({ total: 5, dataNote: "value } { text" });
});
it("按模型、快照、组号配对，并分别统计缓存类、中位数与范围", () => {
  const rows = [row("tools"), row("code"), { ...row("tools", 1), cacheClass: "cached" as const, usage: { ...row("tools").usage, totalTokens: 200 } }, { ...row("code", 1), cacheClass: "cached" as const, usage: { ...row("code").usage, totalTokens: 80 } }];
  const report = summarizeCodeBenchmark(rows);
  expect(report.pairs).toMatchObject([{ comparable: true, savingsPercent: 50 }, { comparable: true, savingsPercent: 60 }]);
  expect(report.groups).toMatchObject([{ cachePair: "uncached/uncached", totalTokenSavingsPercent: { median: 50, min: 50, max: 50 } }, { cachePair: "cached/cached", totalTokenSavingsPercent: { median: 60, min: 60, max: 60 } }]);
  expect(report.pairedBenchmarkComplete).toBe(false);
});
it("错误答案、未知usage、错配模型和缓存不能冒充收益达标", () => {
  const report = summarizeCodeBenchmark([row("tools"), { ...row("code"), correct: false, usage: { complete: false, inputTokens: null, outputTokens: null, totalTokens: null } }, row("tools", 1), { ...row("code", 1), model: "changed-model" }, row("tools", 2), { ...row("code", 2), cacheClass: "cached" }]);
  expect(report.pairs.every(pair => !pair.comparable)).toBe(true);
  expect(report.pairs.every(pair => pair.savingsPercent === null)).toBe(true);
  expect(report.savingsMeasurementComplete).toBe(false);
});
it("100个正确且计量完整的配对才完成验收，简单查询额外成本不外推", () => {
  const rows: BenchmarkRow[] = [];
  for (const surface of ["assistant", "external"] as const) for (const scenario of ["simple", "progress", "coverage", "failures", "create"] as const) for (let group = 0; group < 5; group++) {
    rows.push({ ...row("tools", group), surface, scenario }, { ...row("code", group), surface, scenario, usage: { complete: true, inputTokens: scenario === "simple" ? 110 : 40, outputTokens: 10, totalTokens: scenario === "simple" ? 120 : 50 } });
  }
  const report = summarizeCodeBenchmark(rows);
  expect(report.pairedBenchmarkComplete).toBe(true);
  expect(report.savingsMeasurementComplete).toBe(true);
  expect(report.groups.find(group => group.scenario === "simple")?.totalTokenSavingsPercent.median).toBe(-20);
  expect(summarizeCodeBenchmark([...rows.slice(0, -1), { ...rows.at(-1)!, correct: false }]).savingsMeasurementComplete).toBe(false);
  for (const invalid of [null, NaN, -1, Infinity]) {
    const last = rows.at(-1)!;
    const invalidReport = summarizeCodeBenchmark([...rows.slice(0, -1), { ...last, usage: { ...last.usage, inputTokens: invalid } }]);
    expect(invalidReport.pairedBenchmarkComplete).toBe(false);
    expect(invalidReport.pairs.at(-1)?.comparable).toBe(false);
    expect(invalidReport.groups.at(-1)?.incompleteUsage).toBe(1);
  }
});
const completeSurfaceRows = (surface: BenchmarkRow["surface"]): BenchmarkRow[] => ["simple", "progress", "coverage", "failures", "create"].flatMap(scenario =>
  Array.from({ length: 5 }, (_, group) => ["tools", "code"].map(mode => ({ ...row(mode as BenchmarkRow["mode"], group), surface, scenario: scenario as BenchmarkRow["scenario"] }))).flat());
it("外部平台50条完整时独立报告通过，未运行的内置助手不覆盖外部结果", () => {
  const report = summarizeCodeBenchmark(completeSurfaceRows("external"));
  expect(report.surfaceResults).toEqual([
    { surface: "external", attemptedArms: 50, requiredArms: 50, correctArms: 50, comparablePairs: 25, pairedBenchmarkComplete: true, savingsMeasurementComplete: true },
    { surface: "assistant", attemptedArms: 0, requiredArms: 50, correctArms: 0, comparablePairs: 0, pairedBenchmarkComplete: false, savingsMeasurementComplete: false },
  ]);
  expect(report.pairedBenchmarkComplete).toBe(false);
  expect(report.savingsMeasurementComplete).toBe(false);
});
it("RAG助手失败不抹掉已完成的外部平台结论，但完整发版验收仍保留缺口", () => {
  const failedAssistant = { ...row("tools"), correct: false, disposition: "skip-transport" as const };
  const report = summarizeCodeBenchmark([...completeSurfaceRows("external"), failedAssistant]);
  expect(report.surfaceResults[0]).toMatchObject({ surface: "external", pairedBenchmarkComplete: true, savingsMeasurementComplete: true });
  expect(report.surfaceResults[1]).toMatchObject({ surface: "assistant", attemptedArms: 1, pairedBenchmarkComplete: false });
  expect(report.pairedBenchmarkComplete).toBe(false);
});
it("实际调度先完成全部外部平台任务，后续RAG失败时外部50条结果仍独立保留", async () => {
  const rows: BenchmarkRow[] = [];
  await expect(runBenchmarkPairs(planBenchmarkPairs({ groups: 5 }), async (pair, mode) => {
    rows.push({ ...row(mode, pair.group), ...pair, mode, correct: pair.surface === "external" });
    return pair.surface === "external" ? "pass" : "stop";
  })).rejects.toThrow("业务");
  expect(rows).toHaveLength(51);
  expect(rows.slice(0, 50).every(row => row.surface === "external")).toBe(true);
  expect(summarizeCodeBenchmark(rows).surfaceResults[0]).toMatchObject({ surface: "external", attemptedArms: 50, pairedBenchmarkComplete: true, savingsMeasurementComplete: true });
});
it("完整性拒绝重复记录和缺计量，收益仅报告实测且缓存错配不否定业务完成", () => {
  const rows = completeSurfaceRows("external"), last = rows.at(-1)!;
  for (const invalidRows of [
    [...rows, rows[0]!],
    [...rows.slice(0, -1), { ...last, usage: { ...last.usage, complete: false } }],
  ]) expect(summarizeCodeBenchmark(invalidRows).surfaceResults[0]?.pairedBenchmarkComplete).toBe(false);
  const mismatched = summarizeCodeBenchmark([...rows.slice(0, -1), { ...last, cacheClass: "cached" as const }]);
  expect(mismatched.surfaceResults[0]?.pairedBenchmarkComplete).toBe(true);
  expect(mismatched.surfaceResults[0]?.savingsMeasurementComplete).toBe(false);
  for (const totalTokens of [90, 120]) {
    const measured = summarizeCodeBenchmark(rows.map(row => row.scenario === "create" && row.mode === "code" ? { ...row, usage: { complete: true, inputTokens: totalTokens - 10, outputTokens: 10, totalTokens } } : row));
    expect(measured.surfaceResults[0]?.pairedBenchmarkComplete).toBe(true);
    expect(measured.surfaceResults[0]?.savingsMeasurementComplete).toBe(true);
    expect(measured.groups.find(group => group.scenario === "create")?.totalTokenSavingsPercent.median).toBe(totalTokens === 90 ? 10 : -20);
    expect(measured.savingsThresholdPercent).toBeNull();
  }
});

it("目录外驼峰名称只提示已注册别名，不猜测执行或反射任意名称", () => {
  const names = new Map([["project_get", "project.get"], ["workitem_get", "workitem.get"]]);
  expect(benchmarkToolName("projectGet", names)).toMatchObject({ name: null, error: { details: { availableNames: ["project_get"] } } });
});

it("规划结束后单独交付真实读取值，交付调用没有工具且不改原始历史", async () => {
  const messages = [{ role: "user" as const, content: '输出实时total的JSON' }, { role: "tool" as const, tool_call_id: "read", content: '{"total":7}' }];
  const before = structuredClone(messages);
  const answer = await deliverBenchmarkAnswer({ messages, turn: async (history, tools) => {
    if (tools.length || history[0]?.content !== '输出实时total的JSON' || !history.some(message => message.content === '{"total":7}')) return { content: "wrong-context", calls: [] };
    return { content: '{"total":7}', calls: [] };
  } });
  expect(answer).toBe('{"total":7}');
  expect(messages).toEqual(before);
});
it("交付空正文只再请求一次，所有调用均由计量turn执行", async () => {
  let attempts = 0;
  const answer = await deliverBenchmarkAnswer({ messages: [{ role: "user", content: "输出JSON" }], turn: async () => ({ content: ++attempts === 1 ? "" : '{"ready":true}', calls: [] }) });
  expect(answer).toBe('{"ready":true}');
  expect(attempts).toBe(2);
});
it("最终阶段未执行的工具调用不能冒充用户答案", async () => {
  let attempts = 0;
  await expect(deliverBenchmarkAnswer({ messages: [], turn: async () => { attempts++; return { content: '{"total":7}', calls: [{ id: "unexecuted" }] }; } })).rejects.toHaveProperty("code", "BENCHMARK_FINAL_TOOL_CALL");
  expect(attempts).toBe(2);
});
it("最终工具调用不执行，保留已有回执并允许一次无工具纠正交付", async () => {
  const messages = [{ role: "user" as const, content: "输出实时统计JSON" }, { role: "tool" as const, tool_call_id: "read", content: '{"total":13}' }];
  const before = structuredClone(messages);
  let attempts = 0;
  const answer = await deliverBenchmarkAnswer({ messages, turn: async (history, tools) => {
    expect(tools).toEqual([]);
    expect(history).toContainEqual(before[1]);
    if (++attempts === 1) return { content: '{"total":999}', calls: [{ id: "unexecuted", arguments: "secret" }] };
    expect(history.at(-1)?.content).toContain("未执行");
    expect(JSON.stringify(history)).not.toContain("999");
    expect(JSON.stringify(history)).not.toContain("secret");
    return { content: '{"total":13}', calls: [] };
  } });
  expect(answer).toBe('{"total":13}');
  expect(attempts).toBe(2);
  expect(messages).toEqual(before);
});
it("空正文与未执行调用共用一次纠正额度，不能额外增加模型轮数", async () => {
  let attempts = 0;
  await expect(deliverBenchmarkAnswer({ messages: [], turn: async () => ({ content: "", calls: ++attempts === 1 ? [] : [{ id: "unexecuted" }] }) })).rejects.toHaveProperty("code", "BENCHMARK_FINAL_TOOL_CALL");
  expect(attempts).toBe(2);
});
it("持续空正文有限结束，不能返回占位业务值", async () => {
  let attempts = 0;
  await expect(deliverBenchmarkAnswer({ messages: [], turn: async () => { attempts++; return { content: " ", calls: [] }; } })).rejects.toHaveProperty("code", "BENCHMARK_EMPTY_ANSWER");
  expect(attempts).toBe(2);
});

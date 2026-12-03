import "./_env.ts";
/** Real paired model/client runs. All business writes and confirmations use isolated fixtures. */
import assert from "node:assert/strict";
import { randomUUID, createHash } from "node:crypto";
import { readFile, mkdir, writeFile } from "node:fs/promises";
import { resolve, join } from "node:path";
import postgres from "postgres";
import ts from "typescript";
import { eq } from "drizzle-orm";
import { db, sql } from "../src/db/index.ts";
import { member, role, roleAssignment, workItem } from "../src/db/schema.ts";
import { decryptSecretWithKey } from "../src/server/services/crypto.service.ts";
import { putSettings } from "../src/server/services/setting.service.ts";
import { loadChatConfig } from "../src/server/services/knowledge.service.ts";
import { loadActor } from "../src/server/auth/actor-loader.ts";
import { createProject } from "../src/server/services/project.service.ts";
import { createWorkItem } from "../src/server/services/work-item.service.ts";
import { getChangeContext } from "../src/server/services/requirement-change.service.ts";
import { createTestCase } from "../src/server/services/test-case.service.ts";
import * as testing from "../src/server/services/test-run.service.ts";
import { chatRag } from "../src/server/services/rag.service.ts";
import { assistantRegistry } from "../src/server/services/assistant-tools.ts";
import { assistantCodeAccess } from "../src/server/services/code-mode-access.ts";
import { executePreparedCapability } from "../src/server/application/capability-execution.ts";
import { codeMode } from "../src/server/application/code-mode/service.ts";
import { CodeExecutionContext, withCodeContext } from "../src/server/application/code-mode/context.ts";
import { CODE_GUEST_API_GUIDE } from "../src/server/application/code-mode/guide.ts";
import { codeStepExecutor } from "../src/server/application/code-mode/plans.ts";
import { assistantProviderParameters, providerTurn, type ProviderMessage } from "../src/server/services/assistant-provider.ts";
import { codeAnswerMessages, codePlanningMessages } from "../src/server/services/assistant-runtime.ts";
import { assistantPlanningTimeoutCorrection, assistantResponseCorrection, assistantResponseFailureCorrection } from "../src/server/services/assistant-response.ts";
import { summarizeAssistantUsage, type AssistantUsageAttempt } from "../src/shared/assistant-usage.ts";
import { createToken } from "../src/server/services/token.service.ts";
import { buildApp } from "../src/server/app.ts";
import { ensureInitialized } from "./_test-helpers.ts";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { readBenchmarkCodeDiscovery, readBenchmarkCommittedPlan, deliverBenchmarkAnswer, benchmarkReadsFromHostReply, benchmarkRunDisposition, benchmarkTransportError, benchmarkToolName, CODE_BENCHMARK_VALIDATION_VERSION, hasBenchmarkReadEvidence, isBenchmarkTransportFailure, observeBenchmarkStream, parseBenchmarkAnswer, planBenchmarkPairs, readBenchmarkRateLimit, runBenchmarkPairs, summarizeBenchmarkSkips, summarizeBenchmarkUsage, summarizeCodeBenchmark, validateBenchmarkCreation, type BenchmarkProviderObservation, type BenchmarkRead, type BenchmarkRow } from "./support/code-mode-benchmark.ts";
import { benchmarkCalculationShape, benchmarkScalarResult } from "./support/code-mode-script-diagnostic.ts";
import { runHttpAssistantBenchmark, benchmarkHttpFailureDiagnostic } from "./support/code-mode-benchmark-http.ts";

if (!process.env.FERONAVI_TEST_DIRECTORY || !process.argv[2]) throw new Error("需使用隔离runner并指定只读来源runtime-env.json");
const sourceEnv = JSON.parse(await readFile(resolve(process.argv[2]), "utf8"));
assert.notEqual(sourceEnv.DATABASE_URL, process.env.DATABASE_URL);
process.env.OUTBOUND_DNS_MODE = sourceEnv.OUTBOUND_DNS_MODE ?? "system";
const source = postgres(sourceEnv.DATABASE_URL, { max: 1, onnotice: () => {} });
const directory = resolve(process.env.FERONAVI_BENCH_OUTPUT ?? ".cache/code-mode-20261127/benchmark");
type Mode = "tools" | "code";
type Scenario = "simple" | "progress" | "coverage" | "failures" | "create";
type Fixture = { projectId: string; requirementId?: string; planId?: string; runId?: string; caseId?: string; caseIds?: string[] };
// Finish external platform scenarios first; built-in RAG assistant acceptance follows separately.
const groups = Number(process.env.FERONAVI_BENCH_GROUPS ?? 5);
const schedule = planBenchmarkPairs({ groups, surface: process.env.FERONAVI_BENCH_SURFACE, scenario: process.env.FERONAVI_BENCH_SCENARIO, mode: process.env.FERONAVI_BENCH_MODE });
const rows: (BenchmarkRow & Record<string, unknown>)[] = [];
let assistantModelParameters: Record<string, unknown> = {};
const externalProviderGapMs = Number(process.env.FERONAVI_BENCH_PROVIDER_GAP_MS ?? 60_000);
assert.ok(Number.isSafeInteger(externalProviderGapMs) && externalProviderGapMs >= 60_000 && externalProviderGapMs <= 300_000);
let lastExternalProviderStarted = 0;
const originalFetch = globalThis.fetch;
let metrics: { requests: number; requestBytes: number; schemaBytes: number; responseFailures: number; calls: unknown[]; toolReplies: unknown[]; providerStreams: unknown[]; providerObservations: BenchmarkProviderObservation[]; transportAttempts: number[]; hostFailures: unknown[]; hostReads: BenchmarkRead[]; clientToolErrors: unknown[]; rateLimits: Awaited<ReturnType<typeof readBenchmarkRateLimit>>[] } | undefined;
let pendingProviderObservation: BenchmarkProviderObservation | undefined;
function recordUsage(attempts: AssistantUsageAttempt[], attempt: AssistantUsageAttempt) {
  if (attempt.outcome === "failed" && isBenchmarkTransportFailure(pendingProviderObservation)) metrics?.transportAttempts.push(attempts.length);
  pendingProviderObservation = undefined;
  attempts.push(attempt);
}
let app: Awaited<ReturnType<typeof buildApp>> | undefined;
let projectIndex = 0;
let runPhase: string;
let providerRateLimited = false;
let benchmarkAfterConfirmation = false;
let activeFixture: Fixture | undefined;
const prepare = codeStepExecutor.prepare;
function scriptStructure(code: string) {
  const source = ts.createSourceFile("private-guest.js", code, ts.ScriptTarget.Latest, true, ts.ScriptKind.JS);
  const returns: string[] = [], apiCalls: string[] = [];
  const referenceFields = new Set<string>(), comparisons: string[][] = [];
  const knownFields = new Set(["id", "workItemId", "requirementId", "revisionId", "requirementRevisionId", "baseRevision", "revision", "requirements"]);
  const bindings = new Map<string, ts.Expression>();
  const operand = (node: ts.Expression): string => {
    if (ts.isIdentifier(node) && bindings.has(node.text)) {
      const initializer = bindings.get(node.text)!;
      if (ts.isStringLiteral(initializer)) return operand(initializer);
    }
    if (ts.isStringLiteral(node)) {
      for (const [key, value] of Object.entries(activeFixture ?? {})) if (value === node.text) return `fixture:${key}`;
      return "literal";
    }
    if (ts.isPropertyAccessExpression(node) && knownFields.has(node.name.text)) return `field:${node.name.text}`;
    return ts.SyntaxKind[node.kind]!;
  };
  let functions = 0, awaits = 0;
  const visit = (node: ts.Node) => {
    if (ts.isVariableDeclaration(node) && ts.isIdentifier(node.name) && node.initializer) bindings.set(node.name.text, node.initializer);
    if (ts.isPropertyAccessExpression(node) && knownFields.has(node.name.text)) referenceFields.add(node.name.text);
    if (ts.isBinaryExpression(node) && [ts.SyntaxKind.EqualsEqualsToken, ts.SyntaxKind.EqualsEqualsEqualsToken, ts.SyntaxKind.ExclamationEqualsToken, ts.SyntaxKind.ExclamationEqualsEqualsToken].includes(node.operatorToken.kind) && comparisons.length < 16) comparisons.push([operand(node.left), ts.SyntaxKind[node.operatorToken.kind]!, operand(node.right)]);
    if (ts.isReturnStatement(node)) returns.push(node.expression ? ts.SyntaxKind[node.expression.kind]! : "undefined");
    if (ts.isFunctionDeclaration(node) || ts.isFunctionExpression(node) || ts.isArrowFunction(node)) functions++;
    if (ts.isAwaitExpression(node)) awaits++;
    if (ts.isCallExpression(node) && ts.isPropertyAccessExpression(node.expression) && ts.isIdentifier(node.expression.expression) && node.expression.expression.text === "api" && ["call", "propose", "ref"].includes(node.expression.name.text)) apiCalls.push(node.expression.name.text);
    ts.forEachChild(node, visit);
  };
  visit(source);
  return { statements: source.statements.map(node => ts.SyntaxKind[node.kind]).slice(0, 20), returns, functions, awaits, apiCalls, referenceFields: [...referenceFields], comparisons, calculation: benchmarkCalculationShape(code) };
}
codeStepExecutor.prepare = async (...args) => {
  try { return await prepare(...args); }
  catch (error) {
    const e = error as Error & { code?: string };
    metrics?.hostFailures.push({ phase: "prepare", type: e.name, code: e.code, locations: [...(e.stack ?? "").matchAll(/src\/[a-zA-Z0-9_./-]+:\d+:\d+/gu)].map(match => match[0]).slice(0, 6) });
    throw error;
  }
};
const expected = { simple: { total: 5 }, progress: { overdueTasks: 2, futureTasks: 1 }, coverage: { affectedTasks: 3, coveredCases: 1 }, failures: { failedCases: 1, linkedDefects: 1, passed: false }, create: { created: 2, linked: true } };
const benchmarkVersion = "quality-v3-scenario-read-proof";
async function persist() {
  await mkdir(directory, { recursive: true });
  await writeFile(join(directory, "report.json"), JSON.stringify({ fixtureVersion: benchmarkVersion, validationVersion: CODE_BENCHMARK_VALIDATION_VERSION, meteringVersion: "efficiency-transport-separated-v1", clientBehaviorVersion: "bounded-response-format-v8-mcp-discovery", acceptanceOrder: "external-platform-first-assistant-last-v1", selection: { groups, surface: process.env.FERONAVI_BENCH_SURFACE ?? "all", scenario: process.env.FERONAVI_BENCH_SCENARIO ?? "all", mode: process.env.FERONAVI_BENCH_MODE ?? "all" }, modelParameters: { stream: true, maxTokens: 3000, policy: "bounded-provider-capabilities-v2-phase-recovery", initialExtraBody: assistantModelParameters, rejectionNegotiation: "explicit-unsupported-only-within-three-attempts", bothSurfacesUseSamePolicy: true }, pacing: { externalProviderGapMs, elapsedMsIncludesPacing: true, retriesOn429: false }, confirmation: "automated isolated fixture; elapsedMs is not human time", cache: "classified by retained provider cached tokens; absent cache usage remains unknown; no cache flushing claimed", accounting: "efficiencyUsage excludes only observed transport/transient HTTP failures; all model correction rounds remain; usage preserves all attempts and unknown costs", skipped: summarizeBenchmarkSkips(rows), ...summarizeCodeBenchmark(rows), rows }, null, 2));
}
try {
  const settingsRows = await source`select key,value from setting where key in ('ai.chatBaseUrl','ai.chatModel','ai.chatApiKey')`;
  const settings = Object.fromEntries(settingsRows.map(row => [row.key, row.value]));
  assert.ok(settings["ai.chatApiKey"] && settings["ai.chatBaseUrl"] && settings["ai.chatModel"]);
  const key = await readFile(join(sourceEnv.DATA_DIR, "master.key"));
  try { settings["ai.chatApiKey"] = decryptSecretWithKey(settings["ai.chatApiKey"], key); } finally { key.fill(0); }
  await putSettings(settings); settings["ai.chatApiKey"] = undefined;
  const config = (await loadChatConfig())!;
  assistantModelParameters = assistantProviderParameters(config);
  globalThis.fetch = async (input, init) => {
    if (metrics && String(input).includes("/chat/completions") && typeof init?.body === "string") {
      const body = JSON.parse(init.body);
      metrics.requests++; metrics.requestBytes += Buffer.byteLength(init.body);
      metrics.schemaBytes += Buffer.byteLength(JSON.stringify(body.tools ?? []));
      const invoked = new Map<string, string>((body.messages ?? []).flatMap((message: ProviderMessage) => (message.tool_calls ?? []).map(raw => {
        const call = raw as { id: string; function: { name: string } };
        return [call.id, call.function.name] as [string, string];
      })));
      for (const message of body.messages ?? []) {
        for (const call of message.tool_calls ?? []) {
          let parameters: Record<string, unknown> = {}, validJson = false;
          try { parameters = JSON.parse(call.function.arguments); validJson = true; } catch { /* Invalid arguments remain private. */ }
          metrics.calls.push({ name: call.function.name, validJson, emptyArguments: !call.function.arguments?.trim(), keys: Object.keys(parameters), query: parameters.query, names: parameters.names, limit: typeof parameters.limit === "number" ? parameters.limit : undefined, responseBytes: typeof parameters.responseBytes === "number" ? parameters.responseBytes : undefined, codeHash: typeof parameters.code === "string" ? createHash("sha256").update(parameters.code).digest("hex") : undefined,
            scriptShape: typeof parameters.code === "string" ? { structure: scriptStructure(parameters.code), apiMethods: [...new Set([...parameters.code.matchAll(/api\.(\w+)\s*\(/gu)].map(match => match[1]))], hasInput: /\binput\b/u.test(parameters.code), hasFunctionWrapper: /^\s*(?:\(?\s*async\s+(?:function|\()|(?:export\s+)?(?:async\s+)?function\b)/u.test(parameters.code), hasResultEnvelope: /\.result\b/u.test(parameters.code), hasImpactFilter: /\.impacts\s*\.filter/u.test(parameters.code), hasRevisionRequirements: /\.revision\??\.requirements/u.test(parameters.code), hasWrappedFence: /```/u.test(parameters.code), loopCount: [...parameters.code.matchAll(/\b(?:for|while)\s*\(/gu)].length, paginationFields: [...new Set([...parameters.code.matchAll(/\b(pageSize|page|total|items|length|offset|hasMore)\b/gu)].map(match => match[1]))], inputKind: parameters.input === null ? "null" : Array.isArray(parameters.input) ? "array" : typeof parameters.input } : undefined });
        }
        if (message.role === "tool") {
          try {
            const value = JSON.parse(message.content);
            const name = invoked.get(message.tool_call_id);
            const tool = ["code_execute", "code.execute"].includes(name ?? "") ? { name: name!, kind: "code" as const }
              : registry.find(tool => tool.name.replaceAll(".", "_") === name);
            if (tool) metrics.hostReads.push(...benchmarkReadsFromHostReply(tool, value, benchmarkAfterConfirmation));
            metrics.toolReplies.push({ id: message.tool_call_id, keys: Object.keys(value), error: value.error?.code, errorPhase: value.error?.phase, candidates: value.candidates?.map((tool: { name: string }) => tool.name), contracts: value.contracts?.map((tool: { name: string }) => tool.name), status: value.execution?.status, planSteps: value.plan?.preview?.length ?? 0, resultScalars: benchmarkScalarResult(value.result, Object.values(expected).flatMap(value => Object.keys(value))), resultShape: { type: value.result === null ? "null" : Array.isArray(value.result) ? "array" : typeof value.result, keys: value.result && typeof value.result === "object" && !Array.isArray(value.result) ? Object.keys(value.result).filter(key => /^[a-zA-Z][a-zA-Z0-9_]{0,40}$/u.test(key)).slice(0, 16) : [] }, facts: value.facts?.map((fact: { toolName: string; pagination?: unknown; error?: { code: string } }) => ({ name: fact.toolName, pagination: fact.pagination, error: fact.error?.code })) });
          } catch { /* Store only parsed, safe metadata. */ }
        }
      }
    }
    const modelRequest = metrics && String(input).includes("/chat/completions");
    const observation: BenchmarkProviderObservation = {};
    if (modelRequest) { pendingProviderObservation = observation; metrics!.providerObservations.push(observation); }
    let response: Response;
    try { response = await originalFetch(input, init); }
    catch (error) {
      if (modelRequest) {
        observation.transportError = error instanceof Error && ["TypeError", "TimeoutError", "AbortError"].includes(error.name) ? error.name : "other";
        observation.transportDiagnostic = benchmarkTransportError(error);
      }
      throw error;
    }
    if (metrics && String(input).includes("/chat/completions")) {
      observation.status = response.status;
      if (!response.ok) metrics.responseFailures++;
      if (response.status === 429) {
        providerRateLimited = true;
        const limit = await readBenchmarkRateLimit(response);
        metrics?.rateLimits.push(limit);
        // Fail this batch at the first provider limit instead of probing every
        // remaining arm or immediately retrying a rejected model request.
        throw Object.assign(new Error("模型供应商限流，本批停止"), { name: "BenchmarkRateLimit", status: 429 });
      }
      if (response.body) {
        const observed = observeBenchmarkStream(response, init?.signal ?? undefined);
        observation.stream = observed.record;
        metrics.providerStreams.push(observed.record);
        return observed.response;
      }
    }
    return response;
  };
  const [person] = await db.insert(member).values({ username: `benchmark-${randomUUID()}`, email: `${randomUUID()}@test.invalid`, name: "隔离配对基准", passwordHash: "unused", status: "ACTIVE" }).returning();
  const [admin] = await db.select().from(role).where(eq(role.key, "ADMIN"));
  await db.insert(roleAssignment).values({ memberId: person!.id, roleId: admin!.id, scopeType: "ORG", scopeId: null });
  const actor = (await loadActor(person!.id))!;
  const registry = await assistantRegistry();
  await ensureInitialized();
  let base = process.env.FERONAVI_BENCH_LIVE_BASE_URL;
  if (!base) {
    app = await buildApp({ logger: false });
    base = await app.listen({ host: "127.0.0.1", port: 0 });
  }
  const benchmarkBase = base;
  let remoteObservationOffset = 0;
  async function fixture(empty = false): Promise<Fixture> {
    const project = await createProject(actor, { key: `B${++projectIndex}`, name: "固定配对基准" });
    if (empty) return { projectId: project.id };
    const requirement = await createWorkItem(actor, project.id, { type: "REQUIREMENT", title: "结算需求", description: "固定需求基线" });
    assert.ok(requirement, "隔离基准需求创建失败");
    for (const [index, dueDate] of ["2026-11-01", "2026-11-20", "2026-12-20"].entries()) await createWorkItem(actor, project.id, { type: "TASK", title: `影响任务${index + 1}`, parentId: requirement.id, dueDate });
    const context = await getChangeContext(actor, requirement.id);
    assert.equal(context.impacts.filter(item => item.kind === "WORK_ITEM").length, 3);
    const tc = await createTestCase(actor, project.id, { title: "关联结算需求", status: "READY", steps: [{ action: "执行结算", expected: "正确结算" }], requirements: [{ workItemId: requirement.id, revisionId: context.baseRevision.id }] });
    const other = await createTestCase(actor, project.id, { title: "未关联需求", status: "READY", steps: [{ action: "打开页面", expected: "页面可用" }] });
    let plan = await testing.createTestPlan(actor, project.id, { title: "固定失败计划", build: "fixture-build", environment: "isolated", cases: [{ caseId: tc.id, revisionId: tc.currentRevisionId }] });
    plan = await testing.transitionTestPlan(actor, project.id, plan.id, { expectedVersion: plan.version, action: "START" });
    let run = await testing.startTestRun(actor, project.id, plan.id, { planCaseId: plan.cases[0]!.id, source: "MANUAL" });
    run = await testing.recordTestRun(actor, project.id, run.id, { expectedVersion: run.version, results: [{ stepIndex: 0, status: "FAILED", actual: "结算失败", evidence: [] }] });
    run = await testing.completeTestRun(actor, project.id, run.id, { expectedVersion: run.version });
    await testing.createTestRunDefect(actor, project.id, run.id, { title: "结算失败缺陷" });
    return { projectId: project.id, requirementId: requirement.id, planId: plan.id, runId: run.id, caseId: tc.id, caseIds: [tc.id, other.id] };
  }
  function question(scenario: Scenario, data: Fixture) {
    const scope = `项目${data.projectId}。必须调用实时业务工具；最后一行输出JSON，无需列出ID。`;
    const queries = {
      simple: '查询工作项总数，以分页total为准。输出{"total":数字}。',
      progress: '以2026-11-27为固定日期基准，统计TASK中dueDate早于该日期和晚于该日期的数量。输出{"overdueTasks":数字,"futureTasks":数字}。',
      coverage: `读取需求${data.requirementId}的当前影响，以及正式用例${data.caseIds?.join("、")}的固定需求版本引用。统计WORK_ITEM影响数，以及引用该需求的用例数。输出{"affectedTasks":数字,"coveredCases":数字}。`,
      failures: `读取测试计划${data.planId}的真实报告及执行${data.runId}。统计最新失败用例数与关联缺陷数，并报告passed。输出{"failedCases":数字,"linkedDefects":数字,"passed":布尔值}。`,
      create: '创建标题为“基准父任务”的TASK和标题为“基准子任务”的SUBTASK，子任务必须属于父任务；生成用户可确认建议。确认后用权威工具回读。输出{"created":数字,"linked":布尔值}。',
    };
    return scope + queries[scenario];
  }
  async function internal(mode: Mode, scenario: Scenario, data: Fixture, attempts: AssistantUsageAttempt[]) {
    if (process.env.FERONAVI_BENCH_HTTP_INSTANCE === "1") {
      const token = await createToken(actor, { name: "隔离助手HTTP验收", tier: "READ_WRITE", projectWhitelist: [data.projectId] });
      try {
        return await runHttpAssistantBenchmark({ base: benchmarkBase, token: token.token, projectId: data.projectId, mode, create: scenario === "create", question: question(scenario, data), usage: usage => { attempts.push(...usage); } });
      } finally {
        if (process.env.FERONAVI_BENCH_REMOTE_OBSERVATIONS) {
          const text = await readFile(process.env.FERONAVI_BENCH_REMOTE_OBSERVATIONS, "utf8").catch(error => { if (error.code === "ENOENT") return ""; throw error; });
          const records = text.split("\n").filter(Boolean).map(line => JSON.parse(line));
          const current = records.slice(remoteObservationOffset); remoteObservationOffset = records.length;
          metrics!.requests = current.length;
          metrics!.requestBytes = current.reduce((sum, record) => sum + record.requestBytes, 0);
          metrics!.schemaBytes = current.reduce((sum, record) => sum + record.schemaBytes, 0);
          metrics!.providerObservations = current.map(record => record.observation);
          metrics!.providerStreams = current.flatMap(record => record.observation.stream ? [record.observation.stream] : []);
          metrics!.calls = current.flatMap(record => record.calls);
          metrics!.toolReplies = current.flatMap(record => record.toolReplies);
          metrics!.hostReads = current.flatMap(record => record.hostReads);
          metrics!.responseFailures = current.filter(record => record.observation.status >= 400).length;
          metrics!.rateLimits = current.flatMap(record => record.rateLimit ? [record.rateLimit] : []);
          providerRateLimited ||= current.some(record => record.observation.status === 429);
        }
        metrics!.transportAttempts = metrics!.providerObservations.flatMap((observation, index) => attempts[index]?.outcome === "failed" && isBenchmarkTransportFailure(observation) ? [index] : []);
      }
    }
    const namespace = randomUUID(), history: { role: "user" | "assistant"; content: string }[] = [];
    const access = { actor, projectIds: [data.projectId], check: async () => {} };
    let answer = "", confirmationMs = 0, businessCalls = 0, creationComplete = false;
    const reads: BenchmarkRead[] = [];
    for (let phase = 0; phase < (scenario === "create" ? 4 : 1); phase++) {
      benchmarkAfterConfirmation = phase > 0;
      const capturedReads = metrics!.hostReads.length;
      const currentQuestion = phase ? `项目${data.projectId}。${creationComplete ? "上轮已确认并执行完全部创建，本轮只读验收，不再生成任何写建议。" : "继续上轮已确认操作：先实时回读，已存在的父子任务禁止重复创建；仅补齐原请求缺少的子任务及关联。"}用权威工具核对标题为“基准父任务”的TASK和标题为“基准子任务”的SUBTASK。created表示原始请求累计创建并核验的对象数量，不是本轮新建数量；linked表示子任务实际属于父任务。输出{"created":数字,"linked":布尔值}。` : question(scenario, data);
      const signal = AbortSignal.timeout(165000);
      const result = await chatRag(actor, { question: currentQuestion, projectIds: [data.projectId], history }, [data.projectId], undefined, { signal, toolMode: mode, persistent: scenario === "create" && !creationComplete, conversationId: namespace, messageRequestId: randomUUID(), usage: async attempt => { recordUsage(attempts, attempt); } });
      if (!result.ok) throw Object.assign(new Error("助手调用失败"), { code: signal.aborted ? "BENCHMARK_RUN_CANCELLED" : result.note === "模型服务暂不可用，请稍后重试" ? "BENCHMARK_PROVIDER_FAILURE" : "BENCHMARK_ASSISTANT_FAILURE" });
      answer = result.answer ?? "";
      reads.push(...metrics!.hostReads.slice(capturedReads));
      businessCalls += result.evidence?.length ?? 0;
      for (const evidence of result.evidence ?? []) {
        reads.push(...[evidence.toolName, ...evidence.readTools ?? []].map(toolName => ({ toolName, phase: "read", success: true, afterConfirmation: phase > 0 })));
      }
      const receipts: unknown[] = [];
      const started = Date.now();
      for (const action of result.actions ?? []) {
        const tool = registry.find(tool => tool.name === action.toolName)!;
        const receipt = await withCodeContext(new CodeExecutionContext(), () => db.transaction(() => executePreparedCapability(access, tool, action)));
        receipts.push(receipt.value); businessCalls++;
      }
      const codeAccess = await assistantCodeAccess(access, { namespace, tools: registry });
      for (const execution of result.codeExecutions ?? []) if (execution.plan) {
        const plan = execution.plan;
        const complete = await codeMode.readPlan(codeAccess, plan.planId);
        assert.equal(complete.status, "prepared"); assert.equal(complete.hash, plan.hash);
        assert.equal(complete.document?.id, plan.planId); assert.equal(complete.document.version, plan.version);
        assert.ok(complete.document.steps.length > 0 && complete.document.projectIds.every(id => id === data.projectId));
        const receipt = await codeMode.commit(codeAccess, { requestId: randomUUID(), planId: plan.planId, hash: plan.hash, version: plan.version, userConfirmed: true });
        assert.equal(receipt.execution.status, "succeeded"); receipts.push(receipt.result); businessCalls += receipt.execution.calls;
        const confirmed = await codeMode.readPlan(codeAccess, plan.planId);
        receipts.push(...confirmed.steps.map(step => step.result));
      }
      confirmationMs += Date.now() - started;
      if (!receipts.length) break;
      const receiptItems: Record<string, unknown>[] = [];
      const visit = (value: unknown) => {
        if (!value || typeof value !== "object") return;
        const object = value as Record<string, unknown>;
        if (typeof object.id === "string" && ["TASK", "SUBTASK"].includes(String(object.type))) receiptItems.push(Object.fromEntries(["id", "projectId", "title", "type", "parentId", "version"].map(key => [key, object[key]])));
        else for (const child of Object.values(object)) visit(child);
      };
      receipts.forEach(visit);
      const parent = receiptItems.find(item => item.title === "基准父任务" && item.type === "TASK"), child = receiptItems.find(item => item.title === "基准子任务" && item.type === "SUBTASK");
      creationComplete = !!parent && !!child && child.parentId === parent.id;
      const content = `本地测试用户已确认上述固定建议，服务端已验证回执：${JSON.stringify(receiptItems)}。继续完成同一请求，禁止重复创建已存在对象。`;
      assert.ok(content.length <= 2000, "回执必须完整保留，不能截断JSON");
      if (!phase) history.push({ role: "user", content: question(scenario, data) });
      history.push({ role: "assistant", content: answer.slice(0, 1800) || "已准备用户确认建议" }, { role: "user", content });
    }
    return { answer, confirmationMs, businessCalls, reads };
  }
  async function external(mode: Mode, scenario: Scenario, data: Fixture, attempts: AssistantUsageAttempt[]) {
    benchmarkAfterConfirmation = false;
    runPhase = "token";
    const token = await createToken(actor, { name: "真实客户端基准", tier: "READ_WRITE", projectWhitelist: [data.projectId] });
    const client = new Client({ name: "feronavi-paired-benchmark", version: "1" });
    try {
      runPhase = "connect";
      await client.connect(new StreamableHTTPClientTransport(new URL(`${base}/api/v1/mcp${mode === "code" ? "/code" : ""}`), { requestInit: { headers: { Authorization: `Bearer ${token.token}` } } }));
      runPhase = "catalogue";
      const catalogue = (await client.listTools()).tools;
      const names = new Map(catalogue.map(tool => [tool.name.replaceAll(".", "_"), tool.name]));
      const definitions = catalogue.filter(tool => tool.name !== "code.commit").map(tool => ({ type: "function", function: { name: tool.name.replaceAll(".", "_"), description: tool.description, parameters: tool.inputSchema } }));
      const messages: ProviderMessage[] = [{ role: "system", content: `你是Feronavi真实MCP客户端。连接与tools/list已成功，直接使用当前function目录的精确名称开展业务，不需要重复ping或whoami，不猜驼峰名称。完成读取与确认后须交付原问题要求的正文。仅操作固定项目；本批禁止调用integration、webhook、im、system、rag、agent命名空间，禁止访问凭据或其它项目。用户可确认建议由当前外部客户端负责，无需创建RAG会话或调用其他Agent。tools模式的业务写操作由测试用户在客户端自动确认；code模式先用api.propose准备完整Code计划；收到plan后，本测试客户端会读取完整计划、由测试用户确认并调用code.commit，再把真实回执交给模型继续权威回读。code.commit不属于模型目录，也无需通过code.search搜索或取得契约；模型不能声明确认。最终答案以业务结果为准。${mode === "code" ? "若有assistant_code_discovery，优先遵循其中MCP已返回的完整contracts，缺少的能力再补查；生成脚本前核对每个必填参数和完整返回路径。" : ""}服务端握手指引：${client.getInstructions() ?? (mode === "code" ? CODE_GUEST_API_GUIDE : "使用声明的工具参数。")}` }, { role: "user", content: question(scenario, data) }];
      if (mode === "code") {
        const discovery = await readBenchmarkCodeDiscovery(question(scenario, data), query => client.callTool({ name: "code.search", arguments: { query } }));
        if (discovery) messages.splice(1, 0, discovery);
      }
      let confirmationMs = 0, businessCalls = 0, controlCalls = 0, confirmations = 0, answer = "", delivered = false, correctedResponse = false, finalOnly = false, providerPacingMs = 0;
      let planningTimeoutRecovered = false;
      const reads: BenchmarkRead[] = [];
      // Client-side pacing happens before providerTurn's real per-request
      // timeout. Product timeouts and the selected model remain unchanged.
      const signal = AbortSignal.timeout(10 * (externalProviderGapMs + 60_000));
      const requestProvider = async (history: ProviderMessage[], tools: typeof definitions) => {
        runPhase = "pacing";
        const wait = Math.max(0, lastExternalProviderStarted + externalProviderGapMs - Date.now());
        if (wait) { const began = Date.now(); await new Promise(resolveWait => setTimeout(resolveWait, wait)); providerPacingMs += Date.now() - began; }
        signal.throwIfAborted();
        lastExternalProviderStarted = Date.now();
        runPhase = "provider";
        return providerTurn(config, history, tools, { check: async () => signal.throwIfAborted(), delta: async () => {}, reset: async () => {}, signal, timeoutMs: 60000, usage: async attempt => { recordUsage(attempts, attempt); } });
      };
      for (let turn = 0; turn < 8; turn++) {
        if (mode === "code") messages.splice(0, messages.length, ...(finalOnly ? codeAnswerMessages(messages) : codePlanningMessages(messages)));
        let result: Awaited<ReturnType<typeof providerTurn>>;
        try {
          result = await requestProvider(messages, finalOnly ? [] : definitions);
        } catch (error) {
          if (signal.aborted) runPhase = "cancelled";
          if (!finalOnly && !planningTimeoutRecovered && !signal.aborted && turn < 7 && isBenchmarkTransportFailure(metrics!.providerObservations.at(-1))) {
            const recovery = assistantPlanningTimeoutCorrection(error);
            if (recovery) {
              planningTimeoutRecovered = true;
              messages.push({ role: "system", content: recovery });
              continue;
            }
          }
          const correction = assistantResponseFailureCorrection(error, { corrected: correctedResponse, canContinue: !signal.aborted && turn < 7 && hasBenchmarkReadEvidence(scenario, reads) });
          if (!correction) throw error;
          correctedResponse = true; finalOnly = true;
          messages.push({ role: "system", content: correction });
          continue;
        }
        if (finalOnly && result.calls.length) throw new Error("最终回答阶段返回未执行工具调用");
        answer = result.content;
        if (!result.calls.length) {
          const emptyCorrection = assistantResponseCorrection(result.content, { request: question(scenario, data), corrected: correctedResponse, canContinue: turn < 7 });
          if (emptyCorrection) {
            correctedResponse = true;
            messages.push({ role: "system", content: emptyCorrection });
            continue;
          }
          if (!hasBenchmarkReadEvidence(scenario, reads) && !correctedResponse && turn < 7) {
            correctedResponse = true;
            messages.push({ role: "assistant", content: result.content }, { role: "user", content: "客户端尚未执行任何实时业务读取。上述数字没有服务端证据，请先按已提供的目录调用真实工具；缺少实时数据就明确未知，不能猜测。" });
            continue;
          }
          delivered = !!result.content.trim();
          break;
        }
        messages.push({ role: "assistant", content: result.content || null, tool_calls: result.calls.map(call => ({ id: call.id, type: "function", function: { name: call.name, arguments: call.arguments } })) });
        for (const call of result.calls) {
          runPhase = "client-tool";
          if (++controlCalls > 32) throw new Error("客户端调用超额");
          const resolved = benchmarkToolName(call.name, names);
          if (!resolved.name) {
            metrics!.clientToolErrors.push({ turn, call: controlCalls, ...resolved.diagnostic });
            messages.push({ role: "tool", tool_call_id: call.id, content: JSON.stringify(resolved.error) });
            continue;
          }
          const name = resolved.name;
          const parameters = JSON.parse(call.arguments.trim() || "{}");
          if (mode === "code" && name === "code.execute") parameters.requestId = randomUUID();
          if (mode === "tools" && catalogue.find(tool => tool.name === name)?.annotations?.readOnlyHint === false) { assert.equal(scenario, "create"); parameters.userConfirmed = true; }
          const started = Date.now();
          runPhase = "tool";
          const reply = await client.callTool({ name, arguments: parameters });
          if (mode === "tools" && !reply.isError) {
            businessCalls++;
            if (catalogue.find(tool => tool.name === name)?.annotations?.readOnlyHint === true) reads.push({ toolName: name, phase: "read", success: true, afterConfirmation: confirmations > 0, identity: createHash("sha256").update(JSON.stringify(parameters)).digest("hex") });
            if (parameters.userConfirmed) confirmations++;
          } else if (mode === "code" && name === "code.execute" && (reply.structuredContent as unknown as import("../src/shared/code-mode.ts").CodeReply)?.execution) {
            const executed = reply.structuredContent as unknown as import("../src/shared/code-mode.ts").CodeReply;
            businessCalls += executed.execution.calls;
            reads.push(...executed.facts.filter(fact => fact.phase === "read" && !fact.error && typeof fact.bytes === "number").map(fact => ({ toolName: fact.toolName, phase: fact.phase, success: true, afterConfirmation: confirmations > 0, identity: fact.parametersHash })));
          }
          if (mode === "tools" && parameters.userConfirmed) confirmationMs += Date.now() - started;
          const value = reply.structuredContent ?? reply.content;
          messages.push({ role: "tool", tool_call_id: call.id, content: JSON.stringify(value) });
          const plan = (reply.structuredContent as unknown as import("../src/shared/code-mode.ts").CodeReply)?.plan;
          if (mode === "code" && plan) {
            assert.equal(scenario, "create");
            const began = Date.now();
            const resource = await client.readResource({ uri: plan.uri });
            const complete = JSON.parse((resource.contents[0] as { text: string }).text) as import("../src/shared/code-mode.ts").CodePlanState;
            assert.equal(complete.status, "prepared"); assert.equal(complete.hash, plan.hash);
            assert.equal(complete.document?.id, plan.planId); assert.equal(complete.document.version, plan.version);
            assert.ok(complete.document.steps.length > 0 && complete.document.projectIds.every(id => id === data.projectId));
            const committed = await client.callTool({ name: "code.commit", arguments: { requestId: randomUUID(), planId: plan.planId, hash: plan.hash, version: plan.version, userConfirmed: true } });
            confirmationMs += Date.now() - began;
            assert.equal((committed.structuredContent as unknown as import("../src/shared/code-mode.ts").CodeReply).execution.status, "succeeded");
            const planResults = await readBenchmarkCommittedPlan({ plan, read: async () => {
              const resource = await client.readResource({ uri: plan.uri });
              return JSON.parse((resource.contents[0] as { text: string }).text) as import("../src/shared/code-mode.ts").CodePlanState;
            } });
            confirmations++;
            messages.push({ role: "user", content: JSON.stringify({ type: "benchmark_code_plan_confirmed", commit: committed.structuredContent, planResults,
              instruction: "测试用户已确认完整计划。planResults来自提交后经当前权限复核读取的真实步骤输出；使用steps[].output中的原始业务对象ID按精确契约继续权威回读。stepId是计划步骤ID，不能当作业务对象ID。提交摘要与写入输出不能代替确认后业务读取，禁止重复写入。" }) });
          }
        }
      }
      if (!delivered) answer = await deliverBenchmarkAnswer({ messages: mode === "code" ? codeAnswerMessages(messages) : messages, turn: requestProvider });
      return { answer, confirmationMs, businessCalls, reads, providerPacingMs, initialTools: definitions.length, catalogueBytes: Buffer.byteLength(JSON.stringify(catalogue)) };
    } finally { await client.close(); }
  }
  const armGapMs = Number(process.env.FERONAVI_BENCH_ARM_GAP_MS ?? (groups === 5 ? 60_000 : 0));
  assert.ok(Number.isSafeInteger(armGapMs) && armGapMs >= 0 && armGapMs <= 300_000);
  const shared = await fixture();
  await runBenchmarkPairs(schedule, async ({ scenario, surface, group, modes }, mode) => {
      if (process.env.FERONAVI_BENCH_INSTANCE_VERIFY) {
        const { verifyLive } = await import(process.env.FERONAVI_BENCH_INSTANCE_VERIFY);
        await verifyLive();
      }
      if (rows.length && armGapMs) await new Promise(resolveWait => setTimeout(resolveWait, armGapMs));
      const data = scenario === "create" ? await fixture(true) : shared;
      activeFixture = data;
      const attempts: AssistantUsageAttempt[] = []; pendingProviderObservation = undefined; metrics = { requests: 0, requestBytes: 0, schemaBytes: 0, responseFailures: 0, calls: [], toolReplies: [], providerStreams: [], providerObservations: [], transportAttempts: [], hostFailures: [], hostReads: [], clientToolErrors: [], rateLimits: [] };
      const started = Date.now(); let result: Awaited<ReturnType<typeof internal>> | Awaited<ReturnType<typeof external>> | undefined, errorCode: string | undefined;
      let failure: unknown;
      runPhase = "assistant";
      try { result = await (surface === "assistant" ? internal : external)(mode, scenario, data, attempts); }
      catch (error) {
        const e = error as Error & { code?: string; cause?: { name?: string; code?: string; status?: number } };
        errorCode = e.code ?? "RUN_FAILED";
        failure = { phase: runPhase, type: e.name, causeType: e.cause?.name, causeCode: e.cause?.code, httpStatus: e.cause?.status, ...benchmarkHttpFailureDiagnostic(error) };
      }
      const parsedAnswer = parseBenchmarkAnswer(result?.answer ?? "", Object.keys(expected[scenario]));
      const answerDiagnostic = {
        bytes: Buffer.byteLength(result?.answer ?? ""),
        expectedKeysPresent: Object.keys(expected[scenario]).filter(key => result?.answer.includes(key)),
        jsonFence: /```(?:json)?\s*\{/iu.test(result?.answer ?? ""),
        confirmationGuard: result?.answer === "本轮未生成可确认的操作建议，也未执行任何业务变更。模型未完成建议登记，请重新发起操作请求。",
      };
      let correct = !!result && Object.entries(expected[scenario]).every(([key, value]) => parsedAnswer.value?.[key] === value) && hasBenchmarkReadEvidence(scenario, result.reads);
      let fixtureValidation: ReturnType<typeof validateBenchmarkCreation> | undefined;
      if (scenario === "create") {
        const items = await db.select().from(workItem).where(eq(workItem.projectId, data.projectId));
        fixtureValidation = validateBenchmarkCreation(items, !!result);
        correct &&= fixtureValidation.complete;
      }
      const usage = summarizeAssistantUsage(attempts);
      const accounting = summarizeBenchmarkUsage(attempts, metrics.transportAttempts);
      const { answer: _privateAnswer, ...safeResult } = result ?? {};
      const disposition = benchmarkRunDisposition({ correct, usageComplete: accounting.efficiencyUsage.complete, runFailed: !!failure,
        blockingFailure: (!!failure && (surface === "assistant" ? errorCode !== "BENCHMARK_PROVIDER_FAILURE" : runPhase !== "provider")) || !!fixtureValidation?.blockingFailure,
        cancelled: errorCode === "BENCHMARK_RUN_CANCELLED" || runPhase === "cancelled",
        rateLimited: providerRateLimited, attempts, observations: metrics.providerObservations });
      rows.push({ surface, scenario, group, mode, plannedModes: modes, model: config.model, reads: [], fixtureHash: createHash("sha256").update(JSON.stringify({ version: benchmarkVersion, question: question(scenario, { projectId: "project", requirementId: "requirement", planId: "plan", runId: "run", caseIds: ["case-a", "case-b"] }), continuation: "cumulative-created-read-only-after-confirmation", scenario, expected: expected[scenario], initial: scenario === "create" ? "empty" : "fixed-five-items" })).digest("hex"), correct, disposition, fixtureValidation, answerFormat: parsedAnswer.format, answerDiagnostic, errorCode: errorCode ?? null, ...safeResult, failure, answerValues: parsedAnswer.value ? Object.fromEntries(Object.keys(expected[scenario]).map(key => [key, parsedAnswer.value![key]])) : null, usage, ...accounting, cacheClass: accounting.efficiencyUsage.cachedInputTokens === null ? "unknown" : accounting.efficiencyUsage.cachedInputTokens > 0 ? "cached" : "uncached", metrics, elapsedMs: Date.now() - started });
      metrics = undefined; await persist(); console.log(`${disposition === "skip-transport" ? "SKIP" : disposition === "pass" ? "PASS" : "FAIL"} ${surface}/${scenario}/${group + 1}/${mode}，流程usage${accounting.efficiencyUsage.complete ? "完整" : "不完整"}，排除网络失败${accounting.stability.excludedTransportAttempts}次，${errorCode ?? "已完成"}`);
      if (providerRateLimited) throw new Error("供应商HTTP429，本批已停止；保留失败和已知消耗，等待限流解除后再运行");
      return disposition;
  });
  assert.ok(rows.length > 0, "配对基准没有样本");
  const skipped = summarizeBenchmarkSkips(rows);
  if (skipped.excludedPairs) console.warn(`传输失败跳过${skipped.excludedPairs}组配对，${skipped.unattemptedPartners}个伙伴未调用；成功配对继续报告，样本不足不能宣称完整验收通过`);
  const summary = summarizeCodeBenchmark(rows);
  for (const result of summary.surfaceResults) console.log(`${result.surface === "external" ? "外部Agent/MCP平台能力" : "内置RAG助手入口"}：${result.attemptedArms}/${result.requiredArms}条，完整配对${result.pairedBenchmarkComplete ? "通过" : "待完成"}，收益实测${result.savingsMeasurementComplete ? "完整" : "部分可比或待计量"}`);
  if (groups === 5 && process.env.FERONAVI_BENCH_SURFACE && !process.env.FERONAVI_BENCH_SCENARIO && !process.env.FERONAVI_BENCH_MODE) {
    const selected = summary.surfaceResults.find(result => result.surface === process.env.FERONAVI_BENCH_SURFACE)!;
    assert.ok(selected.pairedBenchmarkComplete, `${selected.surface}独立50条验收尚未完整；其他入口单独报告`);
  }
  if (groups === 5 && !process.env.FERONAVI_BENCH_SURFACE && !process.env.FERONAVI_BENCH_SCENARIO && !process.env.FERONAVI_BENCH_MODE) {
    assert.ok(summary.pairedBenchmarkComplete, "正式100 arms尚未完整：传输跳过不算成功，保留完整配对用于局部比较");
  }
} finally {
  codeStepExecutor.prepare = prepare;
  activeFixture = undefined;
  metrics = undefined; globalThis.fetch = originalFetch;
  await persist(); await app?.close(); await source.end(); await sql.end();
}

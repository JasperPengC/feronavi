/** Real persistent assistant HTTP calls; mutations only target caller-owned isolated fixtures. */
import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import type { AssistantUsageAttempt } from "../../src/shared/assistant-usage.ts";
import type { RagChatResult } from "../../src/shared/rag.ts";
import type { CodePlanState } from "../../src/shared/code-mode.ts";
import type { BenchmarkRead } from "./code-mode-benchmark.ts";
import { ERROR_CODES } from "../../src/shared/errors.ts";

const requestPhases = ["conversation-create", "assistant-message", "action-confirm", "plan-read", "plan-confirm"] as const;
type RequestPhase = typeof requestPhases[number];
/** Persist only fixed protocol fields; never response text, object IDs or credentials. */
export function benchmarkHttpFailureDiagnostic(error: unknown) {
  if (!error || typeof error !== "object" || !("code" in error) || error.code !== "BENCHMARK_HTTP_FAILURE") return {};
  const value = error as Record<string, unknown>;
  return {
    ...(requestPhases.includes(value.requestPhase as RequestPhase) ? { requestPhase: value.requestPhase } : {}),
    ...(Number.isInteger(value.status) && Number(value.status) >= 100 && Number(value.status) <= 599 ? { httpStatus: value.status } : {}),
    ...(ERROR_CODES.includes(value.businessCode as typeof ERROR_CODES[number]) ? { businessCode: value.businessCode } : {}),
  };
}

export async function runHttpAssistantBenchmark(options: {
  base: string; token: string; projectId: string; mode: "tools" | "code"; create: boolean;
  question: string; usage: (attempts: AssistantUsageAttempt[]) => void;
}) {
  let httpRequests = 0, confirmationMs = 0, businessCalls = 0, confirmations = 0;
  const reads: BenchmarkRead[] = [];
  async function request<T>(requestPhase: RequestPhase, path: string, body?: unknown): Promise<T> {
    httpRequests++;
    const response = await fetch(options.base + path, {
      method: body === undefined ? "GET" : "POST",
      headers: { authorization: `Bearer ${options.token}`, "content-type": "application/json" },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      signal: AbortSignal.timeout(175000),
    });
    const value = await response.json().catch(() => null);
    if (!response.ok) throw Object.assign(Error("隔离实例HTTP请求失败"), {
      code: "BENCHMARK_HTTP_FAILURE", status: response.status, requestPhase,
      ...(ERROR_CODES.includes(value?.code) ? { businessCode: value.code } : {}),
    });
    return value as T;
  }
  const conversation = await request<{ id: string }>("conversation-create", "/api/v1/rag/conversations", { projectId: options.projectId, toolMode: options.mode, title: "隔离真实HTTP配对验收" });
  const root = `/api/v1/rag/conversations/${conversation.id}`;
  let answer = "", creationComplete = false;
  const confirmedItems = new Map<string, Record<string, unknown>>();
  for (let phase = 0; phase < (options.create ? 4 : 1); phase++) {
    const receiptReferences = JSON.stringify([...confirmedItems.values()].map(item => Object.fromEntries(["id", "projectId", "title", "type", "parentId"].map(key => [key, item[key]]))));
    const question = phase ? `项目${options.projectId}。${creationComplete ? "上轮已确认并执行完全部创建，本轮只读验收，不再生成任何写建议。" : "继续上轮已确认操作：先实时回读，已存在的父子任务禁止重复创建；仅补齐原请求缺少的子任务及关联。"}服务端累计已确认对象引用：${receiptReferences}。对上述已创建对象逐一读取详情，并用子项的parentId或父项的子项列表核验关联；列表缺少parentId不能代替关系核验。用权威工具核对标题为“基准父任务”的TASK和标题为“基准子任务”的SUBTASK。created表示原始请求累计创建并核验的对象数量，不是本轮新建数量；linked表示子任务实际属于父任务。最后一行输出JSON：{"created":数字,"linked":布尔值}。` : options.question;
    const requestId = randomUUID();
    const result = await request<{ message: { reply: RagChatResult | null } }>("assistant-message", root + "/messages", { requestId, question });
    const reply = result.message.reply;
    options.usage(reply?.usage?.attempts ?? []);
    if (!reply?.ok) throw Object.assign(Error("助手HTTP调用未完成"), { code: reply?.note === "模型服务暂不可用，请稍后重试" ? "BENCHMARK_PROVIDER_FAILURE" : "BENCHMARK_ASSISTANT_FAILURE" });
    answer = reply.answer ?? "";
    businessCalls += reply.evidence?.length ?? 0;
    for (const evidence of reply.evidence ?? []) {
      const verified = evidence.verificationReads;
      const workItemIdentity = (id: unknown, projectId: unknown = evidence.projectId ?? options.projectId) => typeof id === "string" && id
        ? createHash("sha256").update(JSON.stringify(["workitem.get", projectId, id])).digest("hex") : undefined;
      if (verified?.length) reads.push(...verified.map(read => ({ toolName: read.toolName, phase: "read" as const, success: true, afterConfirmation: confirmations > 0,
        identity: read.toolName === "workitem.get" ? workItemIdentity(read.parameters.workItemId, read.parameters.projectId ?? evidence.projectId ?? options.projectId)
          : createHash("sha256").update(JSON.stringify(read.parameters)).digest("hex") })));
      else {
        // A basic get records only its guarded target; lists and ambiguous resource sets prove no detail identity.
        const targets = [...new Set((evidence.resources ?? []).filter(resource => resource.kind === "workItem").map(resource => resource.id))];
        reads.push(...[evidence.toolName, ...evidence.readTools ?? []].map(toolName => ({ toolName, phase: "read" as const, success: true, afterConfirmation: confirmations > 0,
          identity: toolName === "workitem.get" && evidence.toolName === toolName && targets.length === 1 ? workItemIdentity(targets[0]) : undefined })));
      }
    }
    assert.ok(options.create || !(reply.actions?.length || reply.codeExecutions?.some(execution => execution.plan)), "只读验收不得生成写建议");
    const receipts: unknown[] = [];
    const began = Date.now();
    for (const action of reply.actions ?? []) {
      assert.equal(action.status, "pending");
      const decided = await request<{ message: { reply: RagChatResult } }>("action-confirm", `${root}/requests/${requestId}/actions/${action.id}`, { decision: "confirm" });
      const confirmed = decided.message.reply.actions?.find(value => value.id === action.id);
      assert.equal(confirmed?.status, "confirmed");
      receipts.push(confirmed!.result); confirmations++; businessCalls++;
    }
    for (const execution of reply.codeExecutions ?? []) if (execution.plan) {
      const plan = execution.plan;
      const path = `${root}/requests/${requestId}/plans/${plan.planId}`;
      const complete = await request<CodePlanState>("plan-read", path);
      assert.equal(complete.status, "prepared"); assert.equal(complete.hash, plan.hash);
      assert.equal(complete.document?.id, plan.planId); assert.equal(complete.document.version, plan.version);
      assert.ok(complete.document.steps.length > 0 && complete.document.projectIds.every(id => id === options.projectId));
      const confirmed = await request<CodePlanState>("plan-confirm", path + "/decision", { decision: "confirm", requestId: randomUUID(), hash: plan.hash, version: plan.version });
      assert.equal(confirmed.status, "succeeded");
      receipts.push(...confirmed.steps.map(step => step.result)); confirmations++;
    }
    confirmationMs += Date.now() - began;
    if (!receipts.length) break;
    const items: Record<string, unknown>[] = [];
    const visit = (value: unknown) => {
      if (!value || typeof value !== "object") return;
      const row = value as Record<string, unknown>;
      if (typeof row.id === "string" && ["TASK", "SUBTASK"].includes(String(row.type))) { items.push(row); confirmedItems.set(row.id, row); }
      else Object.values(row).forEach(visit);
    };
    receipts.forEach(visit);
    const accumulated = [...confirmedItems.values()];
    const parent = accumulated.find(item => item.title === "基准父任务" && item.type === "TASK");
    const child = accumulated.find(item => item.title === "基准子任务" && item.type === "SUBTASK");
    creationComplete = !!parent && !!child && child.parentId === parent.id;
  }
  return { answer, confirmationMs, businessCalls, reads, httpRequests, confirmations, transport: "persistent-http" as const };
}

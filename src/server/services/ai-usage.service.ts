import { randomUUID } from "node:crypto";
import { createIndependentSql } from "../../db/index.ts";
import {
  normalizeAiUsage,
  type AiCallKind,
  type AiCallSource,
  type AiCallOutcome,
  type ModelSnapshot,
} from "../../shared/ai-usage.ts";
import {
  acknowledgeAiCallOutcome,
  persistAiCallOutcome,
  replayAiCallOutcomes,
} from "./ai-usage-journal.ts";
export { listAiCalls } from "./ai-usage-query.service.ts";
export interface AiCallInput {
  memberId: string | null;
  requestId?: string;
  kind: AiCallKind;
  source: AiCallSource;
  mode?: "tools" | "code" | null;
  snapshot: ModelSnapshot;
  operation?: string | null;
}
async function independent<T>(
  run: (sql: ReturnType<typeof createIndependentSql>) => Promise<T>,
): Promise<T> {
  const sql = createIndependentSql();
  try {
    return await run(sql);
  } finally {
    await sql.end({ timeout: 5 });
  }
}
export async function beginAiCall(input: AiCallInput): Promise<string> {
  return independent(async (sql) => {
    const id = randomUUID();
    // 与结算时间使用同一应用时钟，避免数据库时钟偏移产生负耗时。
    const startedAt = new Date();
    await sql`insert into ai_call_record(id,member_id,request_id,kind,source,mode,snapshot,operation,started_at)
   values(${id},${input.memberId},${input.requestId ?? randomUUID()},${input.kind},${input.source},${input.mode ?? null},${sql.json({ ...input.snapshot })},${input.operation ?? null},${startedAt})`;
    return id;
  });
}
export async function finishAiCall(
  id: string,
  outcome: AiCallOutcome,
  finishedAt = new Date(),
): Promise<boolean> {
  const meter = normalizeAiUsage({ ...outcome });
  // PROCESS_INTERRUPTED 专属于未计配额的自动恢复状态，供应方终态不得占用。
  const errorCode =
    outcome.errorCode === "PROCESS_INTERRUPTED"
      ? "CALL_INTERRUPTED"
      : (outcome.errorCode?.match(/^[A-Z0-9_]{1,80}$/u)?.[0] ?? null);
  return independent(async (sql) => {
    return sql.begin(async (tx) => {
      const [row] =
        await tx`update ai_call_record set status=${outcome.status},input_tokens=${meter.inputTokens},output_tokens=${meter.outputTokens},cached_input_tokens=${meter.cachedInputTokens},total_tokens=${meter.totalTokens},error_code=${errorCode},returned_model=${outcome.returnedModel?.slice(0, 120) ?? null},finished_at=${finishedAt} where id=${id} and (status='RUNNING' or (status='INTERRUPTED' and error_code='PROCESS_INTERRUPTED')) returning member_id,kind,started_at`;
      if (!row) {
        const [existing] =
          await tx`select id from ai_call_record where id=${id}`;
        return !!existing;
      }
      if (!row.member_id || row.kind === "TOOL") return true;
      // 配额保持历史兼容；账本保留 null，计数器仅累加已知下界。
      for (const period of ["DAY", "MONTH"])
        await tx`insert into ai_usage_counter(member_id,period,period_start,embedding_tokens,embedding_calls,query_count,updated_at)
   select ${row.member_id},${period},date_trunc(${period.toLowerCase()},${row.started_at}::timestamptz at time zone 'UTC')::date,${row.kind === "RETRIEVAL" ? 0 : (meter.totalTokens ?? 0)},${row.kind === "RETRIEVAL" ? 0 : 1},${row.kind === "RETRIEVAL" ? 1 : 0},now() where exists(select 1 from member where id=${row.member_id})
   on conflict(member_id,period,period_start) do update set embedding_tokens=ai_usage_counter.embedding_tokens+excluded.embedding_tokens,embedding_calls=ai_usage_counter.embedding_calls+excluded.embedding_calls,query_count=ai_usage_counter.query_count+excluded.query_count,updated_at=now()`;
      return true;
    });
  });
}
/** 只重试幂等结算，不能把已收到的回答转成供应商重试。 */
export async function settleAiCall(
  id: string,
  outcome: Parameters<typeof finishAiCall>[1],
): Promise<void> {
  const finishedAt = new Date();
  let journal: string | undefined;
  try {
    journal = await persistAiCallOutcome(id, outcome, finishedAt);
  } catch {
    console.warn("[ai-usage] 待结算日志落盘失败，继续尝试数据库", {
      callId: id,
    });
  }
  for (const waitMs of [0, 100, 500]) {
    if (waitMs) await new Promise((resolve) => setTimeout(resolve, waitMs));
    try {
      if (!(await finishAiCall(id, outcome, finishedAt))) break;
      if (journal) {
        try {
          await acknowledgeAiCallOutcome(journal);
        } catch {
          console.warn("[ai-usage] 已结算日志清理失败，恢复时自动去重", {
            callId: id,
          });
        }
      }
      return;
    } catch {
      // 事务已提交但连接清理失败时，重试仍由 RUNNING 条件保证不重复累计。
    }
  }
  console.warn(
    journal
      ? "[ai-usage] 调用用量已持久化，等待补记"
      : "[ai-usage] 调用结算未完成且无持久化日志",
    { callId: id },
  );
}
export const recoverPendingAiCalls = () =>
  replayAiCallOutcomes((entry) =>
    finishAiCall(entry.callId, entry.outcome, new Date(entry.finishedAt)),
  );
export async function recoverInterruptedAiCalls(): Promise<void> {
  try {
    await recoverPendingAiCalls();
  } catch {
    // 单个本地目录故障不能阻断同一 worker 的其他领域任务。
    console.warn("[ai-usage] 待结算日志暂不可读取，下轮恢复");
  }
  await independent(async (sql) => {
    await sql`update ai_call_record set status='INTERRUPTED',error_code='PROCESS_INTERRUPTED',finished_at=now() where status='RUNNING' and started_at<now()-interval '15 minutes'`;
  });
}

import { z } from "zod";
import { sql } from "../../db/index.ts";
import { can } from "../permission/engine.ts";
import type { Actor } from "../permission/actor.ts";
import { DomainError, forbidden } from "../../shared/errors.ts";
import {
  AI_CALL_KINDS,
  AI_CALL_SOURCES,
  AI_CALL_STATUSES,
  type AiCallView,
  type ModelSnapshot,
  usageCount,
} from "../../shared/ai-usage.ts";
export const aiUsageFilterSchema = z.object({
  from: z.string().date().optional(),
  to: z.string().date().optional(),
  model: z.string().max(120).optional(),
  revision: z.string().max(128).optional(),
  kind: z.enum(AI_CALL_KINDS).optional(),
  source: z.enum(AI_CALL_SOURCES).optional(),
  mode: z.enum(["tools", "code"]).optional(),
  status: z.enum(AI_CALL_STATUSES).optional(),
  page: z.coerce.number().int().min(1).max(100000).default(1),
  pageSize: z.coerce.number().int().min(1).max(100).default(25),
  granularity: z.enum(["hour", "day"]).default("day"),
});
export function assertAiConfigure(actor: Actor) {
  if (
    !can(
      actor,
      "ai:configure",
      { projectId: null, teamId: null },
      {
        memberProjectIds: new Set(),
        memberTeamIds: new Set(),
        memberId: actor.memberId,
      },
    )
  )
    throw forbidden();
}
const aggregate = () => sql`
 count(*)::int as "calls",count(*) filter(where kind in ('CHAT','EMBEDDING'))::int as "modelCalls",
 count(*) filter(where kind='CHAT')::int as "chatCalls",count(*) filter(where kind='EMBEDDING')::int as "embeddingCalls",
 count(*) filter(where kind='RETRIEVAL')::int as "retrievals",count(*) filter(where kind='TOOL')::int as "toolCalls",
 count(*) filter(where status in ('FAILED','CANCELLED','INTERRUPTED'))::int as "failed",count(*) filter(where status='RUNNING')::int as "running",
 count(*) filter(where kind in ('CHAT','EMBEDDING') and status in ('FAILED','CANCELLED','INTERRUPTED'))::int as "failedModelCalls",
 count(*) filter(where kind in ('CHAT','EMBEDDING') and status='RUNNING')::int as "runningModelCalls",
 round(avg(extract(epoch from (finished_at-started_at))*1000) filter(where kind in ('CHAT','EMBEDDING') and status in ('SUCCEEDED','FAILED','CANCELLED') and finished_at>=started_at)) as "averageDurationMs",
 sum(input_tokens) filter(where kind in ('CHAT','EMBEDDING')) as "inputTokens",sum(output_tokens) filter(where kind in ('CHAT','EMBEDDING')) as "outputTokens",
 sum(cached_input_tokens) filter(where kind in ('CHAT','EMBEDDING')) as "cachedInputTokens",sum(total_tokens) filter(where kind in ('CHAT','EMBEDDING')) as "totalTokens",
 count(*) filter(where kind in ('CHAT','EMBEDDING') and total_tokens is null)::int as "unknownTotalAttempts",
 count(*) filter(where kind in ('CHAT','EMBEDDING') and input_tokens is null)::int as "unknownInputAttempts",
 count(*) filter(where kind='CHAT' and output_tokens is null)::int as "unknownOutputAttempts",
 count(*) filter(where kind='CHAT' and cached_input_tokens is null)::int as "unknownCachedAttempts",
 count(*) filter(where kind in ('CHAT','EMBEDDING') and (input_tokens is null or (kind='CHAT' and (output_tokens is null or cached_input_tokens is null))) and status in ('FAILED','CANCELLED','INTERRUPTED'))::int as "incompleteUsageFailedCalls",
 count(*) filter(where kind in ('CHAT','EMBEDDING') and (input_tokens is null or (kind='CHAT' and (output_tokens is null or cached_input_tokens is null))) and status='RUNNING')::int as "incompleteUsageRunningCalls",
 count(*) filter(where kind in ('CHAT','EMBEDDING') and (input_tokens is null or (kind='CHAT' and (output_tokens is null or cached_input_tokens is null))) and status='SUCCEEDED')::int as "incompleteUsageSucceededCalls"`;
function numbers(row: Record<string, unknown>) {
  return Object.fromEntries(
    Object.entries(row).map(([key, value]) => [
      key,
      value === null
        ? [
            "totalTokens",
            "inputTokens",
            "outputTokens",
            "cachedInputTokens",
          ].includes(key) && Number(row.modelCalls) === 0
          ? 0
          : null
        : usageCount(Number(value)),
    ]),
  );
}
export async function listAiCalls(
  actor: Actor,
  raw: unknown,
  options: { exportRows?: boolean } = {},
) {
  assertAiConfigure(actor);
  const parsed = aiUsageFilterSchema.safeParse(raw);
  if (!parsed.success)
    throw new DomainError(
      "VALIDATION",
      "统计筛选参数不合法",
      parsed.error.issues,
    );
  const filter = parsed.data,
    now = new Date().toISOString().slice(0, 10);
  const from =
      filter.from ??
      new Date(Date.parse(now) - 29 * 86400000).toISOString().slice(0, 10),
    to = filter.to ?? now;
  const days = (Date.parse(to) - Date.parse(from)) / 86400000;
  if (days < 0 || days > 366)
    throw new DomainError("VALIDATION", "统计时间范围须为0至366天", null);
  const granularity =
    filter.granularity === "hour" && days <= 30 ? "hour" : "day";
  const where = sql`started_at>=(${from}::date::timestamp at time zone 'UTC') and started_at<((${to}::date+interval '1 day') at time zone 'UTC')
 and ${filter.model ? sql`snapshot->>'model'=${filter.model}` : sql`true`}
 and ${filter.revision ? sql`snapshot->>'revision'=${filter.revision}` : sql`true`}
 and ${filter.kind ? sql`kind=${filter.kind}` : sql`true`}
 and ${filter.source ? sql`source=${filter.source}` : sql`true`}
 and ${filter.mode ? sql`mode=${filter.mode}` : sql`true`}
 and ${filter.status ? sql`status=${filter.status}` : sql`true`}`;
  return sql.begin("isolation level repeatable read read only", async (tx) => {
    const [total] =
      await tx`select ${aggregate()} from ai_call_record where ${where}`;
    const trend =
      await tx`select date_trunc(${granularity},started_at at time zone 'UTC') at time zone 'UTC' as bucket,${aggregate()} from ai_call_record where ${where} and kind in ('CHAT','EMBEDDING') group by 1 order by 1`;
    const distributionRows =
      await tx`select 'model' dimension,snapshot->>'model' label,count(*)::int "modelCalls",sum(total_tokens) "totalTokens",count(*) filter(where total_tokens is null)::int "unknownTotalAttempts" from ai_call_record where ${where} and kind in ('CHAT','EMBEDDING') group by 2
      union all select 'source',source,count(*)::int,sum(total_tokens),count(*) filter(where total_tokens is null)::int from ai_call_record where ${where} and kind in ('CHAT','EMBEDDING') group by 2
      union all select 'endpoint',snapshot->>'endpointHost',count(*)::int,sum(total_tokens),count(*) filter(where total_tokens is null)::int from ai_call_record where ${where} and kind in ('CHAT','EMBEDDING') group by 2`;
    const distributions = Object.fromEntries(
      ["model", "source", "endpoint"].map((dimension) => {
        const groups = distributionRows
          .filter((row) => row.dimension === dimension)
          .map(({ label, ...values }) => ({
            label: label ? String(label) : null,
            modelCalls: Number(values.modelCalls),
            totalTokens:
              values.totalTokens === null
                ? null
                : usageCount(Number(values.totalTokens)),
            unknownTotalAttempts: Number(values.unknownTotalAttempts),
          }));
        return [
          dimension,
          groups.sort((a, b) => (b.totalTokens ?? 0) - (a.totalTokens ?? 0)),
        ];
      }),
    );
    const models =
      await tx`select snapshot,${aggregate()} from ai_call_record where ${where} and kind in ('CHAT','EMBEDDING') group by snapshot order by count(*) desc limit 101`;
    const rows =
      await tx`select * from ai_call_record where ${where} order by started_at desc,id desc limit ${options.exportRows ? 10001 : filter.pageSize} offset ${options.exportRows ? 0 : (filter.page - 1) * filter.pageSize}`;
    if (options.exportRows && rows.length > 10000)
      throw new DomainError(
        "VALIDATION",
        "最多导出10000条，请缩小筛选范围",
        null,
      );
    // 日基线与月基线是同一份旧累计的不同聚合，只选日，不重复相加。
    const legacy =
      await tx`select to_char(period_start,'YYYY-MM-DD') period_start,sum(tokens) tokens,sum(calls) calls,sum(queries) queries,max(captured_at) captured_at from ai_usage_legacy where period='DAY' and period_start>=${from}::date and period_start<=${to}::date group by period_start order by period_start desc limit 367`;
    // 历史汇总没有模型归属；独立提供范围与总量，让跨月升级后的空账本仍可发现旧用量。
    const [history] =
      await tx`select to_char(min(period_start),'YYYY-MM-DD') "from",to_char(max(period_start),'YYYY-MM-DD') "to",count(distinct period_start)::int days,sum(tokens) tokens,sum(calls) calls,sum(queries) queries from ai_usage_legacy where period='DAY'`;
    return {
      from,
      to,
      granularity,
      trend: trend.map(({ bucket, ...values }) => ({
        at: new Date(bucket).toISOString(),
        ...numbers(values),
      })),
      distributions,
      page: filter.page,
      pageSize: filter.pageSize,
      total: Number(total!.calls),
      summary: numbers(total!),
      legacySummary: history?.from
        ? {
            from: String(history.from),
            to: String(history.to),
            days: Number(history.days),
            tokens: Number(history.tokens),
            calls: Number(history.calls),
            queries: Number(history.queries),
          }
        : null,
      modelsTruncated: models.length > 100,
      models: models.slice(0, 100).map(({ snapshot, ...values }) => ({
        ...(snapshot as ModelSnapshot),
        ...numbers(values),
      })),
      rows: rows.map(
        (r) =>
          ({
            id: r.id,
            memberId: r.member_id,
            requestId: r.request_id,
            kind: r.kind,
            source: r.source,
            mode: r.mode,
            ...r.snapshot,
            status: r.status,
            operation: r.operation,
            errorCode: r.error_code,
            returnedModel: r.returned_model,
            inputTokens:
              r.input_tokens === null ? null : Number(r.input_tokens),
            outputTokens:
              r.output_tokens === null ? null : Number(r.output_tokens),
            cachedInputTokens:
              r.cached_input_tokens === null
                ? null
                : Number(r.cached_input_tokens),
            totalTokens:
              r.total_tokens === null ? null : Number(r.total_tokens),
            startedAt: new Date(r.started_at).toISOString(),
            finishedAt: r.finished_at
              ? new Date(r.finished_at).toISOString()
              : null,
            durationMs: r.finished_at
              ? Math.max(
                  0,
                  new Date(r.finished_at).getTime() -
                    new Date(r.started_at).getTime(),
                )
              : null,
          }) as AiCallView,
      ),
      legacy: legacy.map((r) => ({
        periodStart: String(r.period_start),
        tokens: Number(r.tokens),
        calls: Number(r.calls),
        queries: Number(r.queries),
        capturedAt: new Date(r.captured_at).toISOString(),
      })),
    };
  });
}

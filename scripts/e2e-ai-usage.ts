import "./_env.ts";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { sql, db } from "../src/db/index.ts";
import { member, role, roleAssignment } from "../src/db/schema.ts";
import { eq } from "drizzle-orm";
import { loadActor } from "../src/server/auth/actor-loader.ts";
import * as usage from "../src/server/services/ai-usage.service.ts";
const [m] = await db
  .insert(member)
  .values({
    username: `meter-${randomUUID()}`,
    name: "计量验收",
    passwordHash: "no-login",
    status: "ACTIVE",
  })
  .returning();
const [r] = await db.select().from(role).where(eq(role.key, "ADMIN"));
await db
  .insert(roleAssignment)
  .values({ memberId: m!.id, roleId: r!.id, scopeType: "ORG", scopeId: null });
const actor = (await loadActor(m!.id))!;
const snapshot = {
  providerId: null,
  provider: "OPENAI_COMPAT",
  endpointHost: "model.example",
  model: "model-a",
  revision: "a",
  dimensions: null,
};
const input = {
  memberId: m!.id,
  requestId: randomUUID(),
  kind: "CHAT" as const,
  source: "ASSISTANT" as const,
  mode: "tools" as const,
  snapshot,
  operation: null,
};
try {
  const empty = await usage.listAiCalls(actor, {});
  assert.equal(empty.summary.totalTokens, 0, "没有模型请求时已知用量应为0");
  assert.equal(empty.summary.inputTokens, 0);
  assert.equal(empty.summary.outputTokens, 0);
  assert.equal(empty.summary.cachedInputTokens, 0);
  await sql`insert into ai_usage_legacy(id,member_id,period,period_start,tokens,calls,queries) values(${randomUUID()},${m!.id},'DAY','2026-01-02',321,4,3)`;
  const history = await usage.listAiCalls(actor, {
    from: "2026-12-01",
    to: "2026-12-03",
  });
  assert.equal(history.legacy.length, 0);
  assert.equal(history.legacySummary?.tokens, 321, "范围外的历史汇总仍可发现");
  assert.equal(history.legacySummary?.from, "2026-01-02");
  let callId = "";
  // 模拟数据库时钟领先应用；耗时的开始和结束必须使用同一时钟。
  await sql`alter table ai_call_record alter column started_at set default (now() + interval '1 hour')`;
  const startedAfter = Date.now();
  try {
    await assert.rejects(
      db.transaction(async () => {
        callId = await usage.beginAiCall(input);
        throw new Error("业务回滚");
      }),
      /业务回滚/,
    );
  } finally {
    await sql`alter table ai_call_record alter column started_at set default now()`;
  }
  const startedBefore = Date.now();
  const [started] =
    await sql`select status,started_at from ai_call_record where id=${callId}`;
  assert.equal(started!.status, "RUNNING", "外层回滚不丢调用开始记录");
  assert.ok(
    new Date(started!.started_at).getTime() >= startedAfter &&
      new Date(started!.started_at).getTime() <= startedBefore,
    "数据库时钟偏移不能改变应用记录的调用开始时间",
  );
  await Promise.all(
    Array.from({ length: 5 }, () =>
      usage.finishAiCall(callId, {
        status: "SUCCEEDED",
        inputTokens: 100,
        outputTokens: 20,
        totalTokens: 120,
        cachedInputTokens: 80,
      }),
    ),
  );
  const second = await usage.beginAiCall({
    ...input,
    requestId: randomUUID(),
    snapshot: { ...snapshot, model: "model-b", revision: "b" },
  });
  await usage.finishAiCall(second, {
    status: "FAILED",
    inputTokens: null,
    outputTokens: null,
    totalTokens: null,
    cachedInputTokens: null,
    errorCode: "UPSTREAM_TIMEOUT",
  });
  const tool = await usage.beginAiCall({
    ...input,
    requestId: randomUUID(),
    kind: "TOOL",
    source: "MCP",
    snapshot: {
      providerId: null,
      provider: null,
      endpointHost: null,
      model: null,
      revision: null,
      dimensions: null,
    },
  });
  await usage.finishAiCall(tool, {
    status: "SUCCEEDED",
    inputTokens: null,
    outputTokens: null,
    totalTokens: null,
    cachedInputTokens: null,
  });
  const result = await usage.listAiCalls(actor, {});
  assert.equal(result.total, 3);
  assert.equal(result.summary.modelCalls, 2);
  assert.equal(result.summary.totalTokens, 120);
  assert.equal(result.summary.unknownTotalAttempts, 1);
  assert.equal(result.summary.toolCalls, 1);
  assert.equal(result.models.length, 2);
  assert.equal(result.distributions.model!.length, 2);
  assert.equal(
    result.distributions.source![0]!.modelCalls,
    2,
    "分布只统计模型请求",
  );
  assert.equal(
    result.trend.reduce((n, row) => n + (row.modelCalls ?? 0), 0),
    2,
  );
  assert.equal(
    result.trend.reduce((n, row) => n + (row.totalTokens ?? 0), 0),
    120,
  );
  assert.equal(typeof result.summary.averageDurationMs, "number");
  assert.equal(
    (await usage.listAiCalls(actor, { pageSize: 1 }, { exportRows: true })).rows
      .length,
    3,
    "导出覆盖筛选结果而非当前分页",
  );
  assert.equal(
    (
      await usage.listAiCalls(actor, {
        granularity: "hour",
        from: "2026-01-01",
        to: "2026-12-03",
      })
    ).granularity,
    "day",
  );
  assert.equal(result.rows.find((x) => x.id === callId)!.model, "model-a");
  assert.equal((await usage.listAiCalls(actor, { model: "model-b" })).total, 1);
  assert.equal(
    (await usage.listAiCalls(actor, { model: "model-b" })).summary.totalTokens,
    null,
    "实际请求未知不可补0",
  );
  await assert.rejects(usage.listAiCalls({ ...actor, grants: [] }, {}), {
    code: "FORBIDDEN",
  });
  const stale = await usage.beginAiCall({ ...input, requestId: randomUUID() });
  await sql`update ai_call_record set started_at=now()-interval '20 minutes' where id=${stale}`;
  await usage.recoverInterruptedAiCalls();
  assert.equal(
    (
      await sql`select status,total_tokens from ai_call_record where id=${stale}`
    )[0]!.status,
    "INTERRUPTED",
  );
  assert.equal(
    (
      await sql`select embedding_calls from ai_usage_counter where member_id=${m!.id} and period='MONTH'`
    )[0]!.embedding_calls,
    2,
    "重复结算不能重复计数",
  );
  console.log(
    "PASS 调用账本跨事务保留、幂等计数、模型快照、未知用量、权限和中断恢复",
  );
} finally {
  await sql.end();
}

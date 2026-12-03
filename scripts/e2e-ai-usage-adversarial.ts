import "./_env.ts";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { sql, db } from "../src/db/index.ts";
import { member, role, roleAssignment } from "../src/db/schema.ts";
import { eq } from "drizzle-orm";
import { loadActor } from "../src/server/auth/actor-loader.ts";
import * as usage from "../src/server/services/ai-usage.service.ts";
import { aiCallsCsv } from "../src/shared/ai-usage.ts";

const [m] = await db
  .insert(member)
  .values({
    username: `audit-${randomUUID()}`,
    name: "对抗验收",
    passwordHash: "no-login",
    status: "ACTIVE",
  })
  .returning();
const [admin] = await db.select().from(role).where(eq(role.key, "ADMIN"));
await db.insert(roleAssignment).values({
  memberId: m!.id,
  roleId: admin!.id,
  scopeType: "ORG",
  scopeId: null,
});
const actor = (await loadActor(m!.id))!;
const snapshot = {
  providerId: null,
  provider: "OPENAI_COMPAT",
  endpointHost: "fixture.invalid",
  model: "audit-model",
  revision: "v1",
  dimensions: null,
};
const input = {
  memberId: m!.id,
  kind: "CHAT" as const,
  source: "ASSISTANT" as const,
  mode: "tools" as const,
  snapshot,
};
const complete = {
  status: "SUCCEEDED" as const,
  inputTokens: 10,
  outputTokens: 5,
  cachedInputTokens: 0,
  totalTokens: 15,
};
let passed = 0;
function pass(name: string) {
  console.log(`PASS ${++passed} ${name}`);
}

try {
  // PostgreSQL sequence increments survive rollback: fail exactly the first UPDATE.
  const retryId = await usage.beginAiCall({
    ...input,
    requestId: "settlement-retry",
  });
  await sql`create sequence audit_settlement_attempt`;
  await sql`create function audit_fail_first_settlement() returns trigger language plpgsql as $$
    begin
      if new.request_id = 'settlement-retry' and nextval('audit_settlement_attempt') = 1 then
        raise exception 'injected serialization failure' using errcode = '40001';
      end if;
      return new;
    end $$`;
  await sql`create trigger audit_settlement_fault before update on ai_call_record for each row execute function audit_fail_first_settlement()`;
  const settledAt = Date.now();
  await usage.settleAiCall(retryId, complete);
  const [retried] =
    await sql`select status,total_tokens,finished_at from ai_call_record where id=${retryId}`;
  assert.equal(retried!.status, "SUCCEEDED");
  assert.equal(Number(retried!.total_tokens), 15);
  assert.ok(
    new Date(retried!.finished_at).getTime() - settledAt < 100,
    "重试等待不能算作模型耗时",
  );
  await sql`drop trigger audit_settlement_fault on ai_call_record`;
  await Promise.all(
    Array.from({ length: 20 }, () => usage.settleAiCall(retryId, complete)),
  );
  const counters =
    await sql`select embedding_calls,embedding_tokens from ai_usage_counter where member_id=${m!.id}`;
  assert.equal(counters.length, 2);
  for (const counter of counters) {
    assert.equal(counter.embedding_calls, 1);
    assert.equal(Number(counter.embedding_tokens), 15);
  }
  pass("真实事务瞬时故障恢复 + 20 路重复结算只计一次，耗时不含重试等待");

  const range = { from: "2026-02-01", to: "2026-02-01", model: "audit-model" };
  const rows = [
    ["2026-01-31T23:59:59.999Z", "CHAT", "SUCCEEDED", 99, 99, 0, 198, "v0"],
    ["2026-02-01T00:00:00.000Z", "CHAT", "SUCCEEDED", 10, 5, 0, 15, "v1"],
    ["2026-02-01T23:59:59.999Z", "CHAT", "FAILED", null, null, null, 7, "v2"],
    [
      "2026-02-01T01:00:00.000Z",
      "EMBEDDING",
      "SUCCEEDED",
      3,
      null,
      null,
      3,
      "v1",
    ],
    [
      "2026-02-01T02:00:00.000Z",
      "CHAT",
      "RUNNING",
      null,
      null,
      null,
      null,
      "v1",
    ],
    [
      "2026-02-01T03:00:00.000Z",
      "RETRIEVAL",
      "SUCCEEDED",
      null,
      null,
      null,
      null,
      "v1",
    ],
    [
      "2026-02-01T04:00:00.000Z",
      "TOOL",
      "FAILED",
      null,
      null,
      null,
      null,
      "v1",
    ],
    ["2026-02-02T00:00:00.000Z", "CHAT", "SUCCEEDED", 99, 99, 0, 198, "v3"],
  ] as const;
  for (const [at, kind, status, i, o, c, t, revision] of rows) {
    await sql`insert into ai_call_record(member_id,request_id,kind,source,mode,snapshot,status,input_tokens,output_tokens,cached_input_tokens,total_tokens,started_at,finished_at)
      values(${m!.id},${randomUUID()},${kind},'ASSISTANT','tools',${JSON.stringify({ ...snapshot, revision })}::jsonb,${status},${i},${o},${c},${t},${at},${status === "RUNNING" ? null : new Date(Date.parse(at) + 200).toISOString()})`;
  }
  const result = await usage.listAiCalls(actor, { ...range, pageSize: 2 });
  assert.equal(result.total, 6);
  assert.equal(result.summary.modelCalls, 4);
  assert.equal(result.summary.totalTokens, 25);
  assert.equal(result.summary.inputTokens, 13);
  assert.equal(result.summary.outputTokens, 5);
  assert.equal(result.summary.unknownTotalAttempts, 1);
  assert.equal(result.summary.unknownInputAttempts, 2);
  assert.equal(result.summary.unknownOutputAttempts, 2);
  assert.equal(result.summary.unknownCachedAttempts, 2);
  assert.equal(result.summary.failedModelCalls, 1);
  assert.equal(result.summary.runningModelCalls, 1);
  assert.equal(result.summary.averageDurationMs, 200);
  assert.equal(result.models.length, 2, "同名模型按版本快照聚合");
  pass(
    "UTC 两端边界 + 混合模型/检索/工具 + 已知零值与分项缺失 + 进行中成功率分母",
  );

  const exported = await usage.listAiCalls(actor, range, { exportRows: true });
  const paged = [];
  for (let page = 1; page <= 3; page++)
    paged.push(
      ...(await usage.listAiCalls(actor, { ...range, pageSize: 2, page })).rows,
    );
  assert.deepEqual(
    paged.map((r) => r.id),
    exported.rows.map((r) => r.id),
  );
  assert.equal(new Set(paged.map((r) => r.id)).size, 6);
  for (const key of ["model", "source", "endpoint"])
    assert.equal(
      result.distributions[key]!.reduce(
        (n, row) => n + (row.totalTokens ?? 0),
        0,
      ),
      25,
    );
  assert.equal(
    result.trend.reduce((n, row) => n + (row.totalTokens ?? 0), 0),
    25,
  );
  const version = await usage.listAiCalls(actor, { ...range, revision: "v2" });
  assert.equal(version.total, 1);
  assert.equal(version.summary.totalTokens, 7);
  assert.equal(version.summary.inputTokens, null);
  const hourly = await usage.listAiCalls(actor, {
    ...range,
    granularity: "hour",
  });
  assert.equal(hourly.granularity, "hour");
  assert.equal(hourly.trend.length, 4);
  pass(
    "分页无漏重 + CSV 全量导出与筛选一致 + 三种分布及趋势对账 + 同名不同版本",
  );

  for (const raw of [
    { from: "2026-02-30" },
    { from: "2026-02-03", to: "2026-02-01" },
    { from: "2025-01-01", to: "2026-02-01" },
    { page: 0 },
    { pageSize: 101 },
    { page: "NaN" },
    { kind: "UNKNOWN" },
    { status: "' OR true --" },
    { model: "a".repeat(121) },
  ])
    await assert.rejects(usage.listAiCalls(actor, raw), { code: "VALIDATION" });
  assert.equal(
    (await usage.listAiCalls(actor, { ...range, model: "' OR true --" })).total,
    0,
  );
  await assert.rejects(
    usage.listAiCalls({ ...actor, grants: [] }, range, { exportRows: true }),
    { code: "FORBIDDEN" },
  );
  await assert.rejects(
    usage.listAiCalls(
      {
        ...actor,
        grants: [
          { roleKey: "VIEWER", scopeType: "ORG", scopeId: null },
          { roleKey: "AI", scopeType: "TEAM", scopeId: randomUUID() },
        ],
        rolePermissions: new Map([
          ["VIEWER", new Set(["page:read"])],
          ["AI", new Set(["ai:configure"])],
        ]),
      },
      range,
    ),
    { code: "FORBIDDEN" },
  );
  pass("9 组非法参数 + SQL 注入字符串 + 导出越权 + 跨角色拼接权限均拒绝");

  const malicious = [
    "=SUM(1,2)",
    " +cmd",
    "\t@SUM(1)",
    "\r-DDE",
    'quoted"\nmultiline',
  ];
  for (const model of malicious) {
    const csv = aiCallsCsv([{ ...exported.rows[0]!, model }]);
    assert.ok(csv.startsWith("\uFEFF"));
    assert.ok(!csv.includes("null"));
    assert.ok(
      csv.includes(
        `"${(/^\s*[=+\-@\t\r]/u.test(model) ? "'" : "") + model.replaceAll('"', '""')}"`,
      ),
    );
  }
  pass("CSV 公式前缀、空白前缀、换行、引号与未知空值");

  await sql`insert into ai_call_record(request_id,kind,source,snapshot,status,total_tokens,started_at)
    select 'bulk-'||g,'CHAT','MODEL_TEST',jsonb_build_object('model','bulk','revision',g::text),'SUCCEEDED',1,'2026-02-01'::timestamptz from generate_series(1,10001) g`;
  const bulk = await usage.listAiCalls(actor, {
    ...range,
    model: "bulk",
    pageSize: 1,
  });
  assert.equal(bulk.total, 10001);
  assert.equal(bulk.models.length, 100);
  assert.equal(bulk.modelsTruncated, true);
  assert.equal(bulk.summary.totalTokens, 10001);
  await assert.rejects(
    usage.listAiCalls(actor, { ...range, model: "bulk" }, { exportRows: true }),
    { code: "VALIDATION" },
  );
  assert.equal(
    (
      await usage.listAiCalls(actor, {
        ...range,
        model: "bulk",
        pageSize: 1,
        exportRows: true,
      })
    ).rows.length,
    1,
    "URL 参数不能开启内部导出模式",
  );
  await sql`delete from ai_call_record where request_id='bulk-10001'`;
  assert.equal(
    (
      await usage.listAiCalls(
        actor,
        { ...range, model: "bulk" },
        { exportRows: true },
      )
    ).rows.length,
    10000,
  );
  pass(
    "10001 条记录导出阻断、10000 条完整导出、模型分组截断提示和查询参数隔离",
  );

  const interrupted = await usage.beginAiCall({
    ...input,
    requestId: "interrupted",
  });
  await sql`update ai_call_record set started_at=now()-interval '20 minutes' where id=${interrupted}`;
  await usage.recoverInterruptedAiCalls();
  await usage.recoverInterruptedAiCalls();
  const [recovered] =
    await sql`select status,total_tokens from ai_call_record where id=${interrupted}`;
  assert.equal(recovered!.status, "INTERRUPTED");
  assert.equal(recovered!.total_tokens, null);
  const [quota] =
    await sql`select embedding_calls from ai_usage_counter where member_id=${m!.id} and period='MONTH'`;
  assert.equal(quota!.embedding_calls, 1);
  pass("中断恢复幂等、不补造未知 Token、不重复计配额");
  console.log(`对抗式数据库验收完成：${passed} 组通过`);
} finally {
  await sql.end();
}

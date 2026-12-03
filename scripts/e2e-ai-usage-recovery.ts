import "./_env.ts";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { spawn } from "node:child_process";
import { readdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { sql, db } from "../src/db/index.ts";
import { member } from "../src/db/schema.ts";
import {
  beginAiCall,
  finishAiCall,
  recoverInterruptedAiCalls,
} from "../src/server/services/ai-usage.service.ts";
import { persistAiCallOutcome } from "../src/server/services/ai-usage-journal.ts";

assert.match(
  new URL(process.env.DATABASE_URL!).pathname,
  /^\/feronavi_test_/u,
  "仅允许一次性测试库",
);
const directory = join(process.env.DATA_DIR!, "ai-usage-pending");
const [m] = await db
  .insert(member)
  .values({
    username: `journal-${randomUUID()}`,
    name: "补偿验收",
    passwordHash: "no-login",
    status: "ACTIVE",
  })
  .returning();
const input = {
  memberId: m!.id,
  kind: "CHAT" as const,
  source: "MODEL_TEST" as const,
  snapshot: {
    providerId: null,
    provider: null,
    endpointHost: null,
    model: "recovery-fixture",
    revision: "v1",
    dimensions: null,
  },
};
const outcome = {
  status: "SUCCEEDED" as const,
  inputTokens: 5,
  outputTokens: 2,
  cachedInputTokens: 0,
  totalTokens: 7,
};
const children = new Set<ReturnType<typeof spawn>>();
const pendingFiles = async () =>
  (await readdir(directory).catch(() => [])).filter((name) =>
    name.endsWith(".json"),
  );
const saved = async (id: string) => {
  const name = (await pendingFiles()).find((file) => file.startsWith(id));
  assert.ok(name, "应存在可跨进程读取的用量日志");
  return JSON.parse(await readFile(join(directory, name), "utf8"));
};
async function waitFor(check: () => Promise<boolean>) {
  const deadline = Date.now() + 10000;
  while (Date.now() < deadline) {
    if (await check()) return;
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  throw Error("测试条件未在期限内出现");
}
function start(mode: string, id = "") {
  const child = spawn(
    process.execPath,
    ["scripts/support/ai-usage-recovery-child.ts", mode, id],
    { env: process.env, stdio: ["ignore", "pipe", "pipe", "ipc"] },
  );
  children.add(child);
  let message: Record<string, unknown> | undefined;
  let output = "";
  child.stdout?.on("data", (part) => {
    output = (output + String(part)).slice(-10000);
  });
  child.stderr?.on("data", (part) => {
    output = (output + String(part)).slice(-10000);
  });
  child.on("message", (value) => {
    message = value as Record<string, unknown>;
  });
  const timeout = setTimeout(() => child.kill("SIGKILL"), 15000);
  const exit = new Promise<{
    code: number | null;
    signal: NodeJS.Signals | null;
  }>((resolve, reject) => {
    child.on("error", reject);
    child.on("exit", (code, signal) => {
      clearTimeout(timeout);
      children.delete(child);
      resolve({ code, signal });
    });
  });
  return { child, exit, message: () => message, output: () => output };
}
async function run(mode: string, id = "") {
  const task = start(mode, id);
  const result = await task.exit;
  assert.equal(result.code, 0, `${mode} 子进程失败: ${task.output()}`);
  return task.message();
}
async function assertSettled(id: string, at: string) {
  const [row] =
    await sql`select status,total_tokens,finished_at,error_code from ai_call_record where id=${id}`;
  assert.equal(row!.status, "SUCCEEDED");
  assert.equal(Number(row!.total_tokens), 7);
  assert.equal(new Date(row!.finished_at).toISOString(), at);
  assert.equal(row!.error_code, null);
}
let passed = 0;
const pass = (name: string) => console.log(`PASS ${++passed} ${name}`);
try {
  await sql`create function audit_usage_outage() returns trigger language plpgsql as $$
    begin
      if new.request_id='outage' then raise exception 'injected database outage'; end if;
      if new.request_id='crash-before-commit' then perform pg_advisory_xact_lock(84261203); end if;
      return new;
    end $$`;
  await sql`create trigger audit_usage_fault before update on ai_call_record for each row execute function audit_usage_outage()`;
  const outage = await beginAiCall({ ...input, requestId: "outage" });
  await run("settle", outage);
  const entry = await saved(outage);
  assert.equal(entry.outcome.totalTokens, 7);
  const rejected = await run("recover");
  assert.equal((rejected!.stats as { failed: number }).failed, 1);
  assert.equal((await pendingFiles()).length, 1);
  await sql`alter table ai_call_record disable trigger audit_usage_fault`;
  await run("recover");
  await assertSettled(outage, entry.finishedAt);
  assert.equal((await pendingFiles()).length, 0);
  pass("持续数据库故障后新进程补记，保留原始结束时间");

  const beforeCommit = await beginAiCall({
    ...input,
    requestId: "crash-before-commit",
  });
  const lock = await sql.reserve();
  try {
    await lock`select pg_advisory_lock(84261203)`;
    await sql`alter table ai_call_record enable trigger audit_usage_fault`;
    const task = start("settle", beforeCommit);
    await waitFor(async () => {
      const [waiting] =
        await sql`select count(*)::int n from pg_stat_activity where datname=current_database() and wait_event='advisory'`;
      return (
        waiting!.n > 0 &&
        (await pendingFiles()).some((name) => name.startsWith(beforeCommit))
      );
    });
    task.child.kill("SIGKILL");
    assert.equal((await task.exit).signal, "SIGKILL");
  } finally {
    await lock`select pg_advisory_unlock(84261203)`;
    lock.release();
  }
  const beforeEntry = await saved(beforeCommit);
  await run("recover");
  await assertSettled(beforeCommit, beforeEntry.finishedAt);
  assert.equal((await pendingFiles()).length, 0);
  pass("日志落盘后、数据库提交前 SIGKILL，新进程恢复成功");

  const afterCommit = await beginAiCall({
    ...input,
    requestId: "crash-after-commit",
  });
  const task = start("commit-without-ack", afterCommit);
  await waitFor(async () => task.message()?.type === "committed");
  const afterEntry = await saved(afterCommit);
  await assertSettled(afterCommit, afterEntry.finishedAt);
  task.child.kill("SIGKILL");
  assert.equal((await task.exit).signal, "SIGKILL");
  await Promise.all([run("recover"), run("recover")]);
  await assertSettled(afterCommit, afterEntry.finishedAt);
  assert.equal((await pendingFiles()).length, 0);
  pass("数据库已提交、日志未删除时 SIGKILL，两个恢复进程不重复计数");

  const stale = await beginAiCall({ ...input, requestId: "late-result" });
  await sql`update ai_call_record set started_at=now()-interval '20 minutes' where id=${stale}`;
  await recoverInterruptedAiCalls();
  const [old] = await sql`select status from ai_call_record where id=${stale}`;
  assert.equal(old!.status, "INTERRUPTED");
  const originalTime = new Date(Date.now() - 10 * 60_000);
  await persistAiCallOutcome(stale, outcome, originalTime);
  await Promise.all([run("recover"), run("recover")]);
  await assertSettled(stale, originalTime.toISOString());
  await persistAiCallOutcome(
    stale,
    { ...outcome, totalTokens: 999, status: "FAILED" },
    new Date(),
  );
  await run("recover");
  await assertSettled(stale, originalTime.toISOString());
  const counters =
    await sql`select embedding_calls,embedding_tokens from ai_usage_counter where member_id=${m!.id}`;
  assert.equal(counters.length, 2);
  for (const counter of counters) {
    assert.equal(counter.embedding_calls, 4);
    assert.equal(Number(counter.embedding_tokens), 28);
  }
  pass("纠正自动中断、保护已有终态，DAY/MONTH 均恰好 4 次/28 Token");

  const terminal = await beginAiCall({
    ...input,
    requestId: "explicit-interrupted",
  });
  for (let i = 0; i < 2; i++)
    await finishAiCall(terminal, {
      ...outcome,
      status: "INTERRUPTED",
      errorCode: "PROCESS_INTERRUPTED",
    });
  const terminalCounters =
    await sql`select embedding_calls,embedding_tokens from ai_usage_counter where member_id=${m!.id}`;
  for (const counter of terminalCounters) {
    assert.equal(counter.embedding_calls, 5);
    assert.equal(Number(counter.embedding_tokens), 35);
  }
  pass("显式中断不能伪装成自动恢复标记，重复结算仍只计一次");

  const missing = randomUUID();
  await persistAiCallOutcome(missing, outcome, new Date());
  const corrupt = await persistAiCallOutcome(randomUUID(), outcome, new Date());
  await writeFile(corrupt, "partial write");
  const bulk =
    await sql`insert into ai_call_record(request_id,kind,source,snapshot) select 'bulk-'||g,'CHAT','MODEL_TEST','{}'::jsonb from generate_series(1,101) g returning id`;
  for (const row of bulk)
    await persistAiCallOutcome(row.id, outcome, new Date());
  const first = await run("recover");
  const firstStats = first!.stats as {
    replayed: number;
    quarantined: number;
    missing: number;
  };
  assert.equal(
    firstStats.replayed + firstStats.quarantined + firstStats.missing,
    100,
  );
  assert.equal((await pendingFiles()).length, 3);
  await run("recover");
  assert.equal((await pendingFiles()).length, 0);
  assert.equal((await readdir(join(directory, "quarantine"))).length, 2);
  const [total] =
    await sql`select count(*)::int n,sum(total_tokens)::int tokens from ai_call_record where request_id like 'bulk-%' and status='SUCCEEDED'`;
  assert.deepEqual(total, { n: 101, tokens: 707 });
  pass("100 条批次上限、101 条跨批恢复、坏日志和无账本日志隔离保留");
  console.log(`持久化补偿隔离验收完成：${passed} 组通过`);
} finally {
  for (const child of children) child.kill("SIGKILL");
  await sql.end();
}

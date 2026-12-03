import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { db, sql } from '../../src/db/index.ts';
import * as repo from '../../src/server/repos/code-mode.repo.ts';

/** 真实隔离数据库：清理正文不应删除去重墓碑，也不能清理活跃/未知记录。 */
export async function auditCodeModeRetention() {
  const principal = { memberId: randomUUID(), origin: 'token' as const, credentialScope: randomUUID(), projectIds: [] };
  const hash = 'e'.repeat(64);
  const checks: string[] = [];
  await sql`insert into member(id,username,name,email,password_hash,status) values
    (${principal.memberId}::uuid,${randomUUID()},'Retention audit',${randomUUID() + '@test.invalid'},'unused-test-account','ACTIVE')`;
  const generation = await repo.currentGeneration();
  await db.transaction(async () => {
    const requests: { id: string; key: string; status: string; days: number; policyOnly: boolean }[] = [];
    const cases = [
      ...['completed', 'failed', 'cancelled'].flatMap(status => [31, 30, 29].map(days => ({ status, days, policyOnly: false }))),
      ...['running', 'unknown'].map(status => ({ status, days: 31, policyOnly: false })),
      { status: 'completed', days: 31, policyOnly: true },
    ];
    for (const item of cases) {
      const id = randomUUID(), key = randomUUID();
      const body = item.policyOnly ? null : { retainedBody: key };
      await sql`insert into code_request(id,member_id,origin,credential_scope,request_key,request_hash,kind,generation,project_ids,status,reply,error,access_policy,ended_at)
        values(${id}::uuid,${principal.memberId}::uuid,'token',${principal.credentialScope},${key},${hash},'execute',${generation}::uuid,'[]'::jsonb,${item.status},
        ${body ? JSON.stringify(body) : null}::jsonb,${body ? JSON.stringify(body) : null}::jsonb,'{"reads":[]}'::jsonb,now()-make_interval(days=>${item.days}))`;
      requests.push({ id, key, ...item });
    }
    const plans: { id: string; step: string; status: string; days: number }[] = [];
    const terminal = ['succeeded', 'partially_succeeded', 'blocked', 'failed', 'cancelled', 'expired', 'superseded'];
    const planCases = [
      ...terminal.flatMap(status => [31, 30, 29].map(days => ({ status, days }))),
      ...['prepared', 'committing', 'unknown'].map(status => ({ status, days: 31 })),
    ];
    for (const item of planCases) {
      const id = randomUUID(), step = randomUUID();
      await sql`insert into code_plan(id,request_id,generation,document,hash,status,expires_at,updated_at)
        values(${id}::uuid,${requests[0]!.id}::uuid,${generation}::uuid,'{"formatVersion":1,"steps":[{"parameters":{"preserved":true}}]}'::jsonb,
        ${hash},${item.status},now()+interval '15 minutes',now()-make_interval(days=>${item.days}))`;
      await sql`insert into code_step(id,plan_id,ordinal,tool_name,status,result,error)
        values(${step}::uuid,${id}::uuid,0,'fixture.write','succeeded','{"saved":true}'::jsonb,'{"code":"FIXTURE"}'::jsonb)`;
      plans.push({ id, step, ...item });
    }
    const oldCancel = randomUUID(), liveCancel = randomUUID();
    await sql`insert into code_cancel(member_id,origin,credential_scope,request_key,expires_at) values
      (${principal.memberId}::uuid,'token',${principal.credentialScope},${oldCancel},now()-interval '1 second'),
      (${principal.memberId}::uuid,'token',${principal.credentialScope},${liveCancel},now()+interval '1 minute')`;
    await repo.pruneCodeHistory();
    for (const item of requests) {
      const current = await repo.getRequest(principal, item.key);
      const shouldPrune = item.days > 30 && ['completed', 'failed', 'cancelled'].includes(item.status);
      if (shouldPrune) {
        assert.equal(current.reply, null, `${item.status}/${item.days}: reply body expires`);
        assert.equal(current.error, null, `${item.status}/${item.days}: error body expires`);
        // JSON null 与 SQL NULL 都解码为 null；仅剩策略的记录也必须清理。
        assert.equal(current.accessPolicy, null, `${item.status}/${item.days}: access policy expires`);
      } else {
        assert.deepEqual(current.reply, { retainedBody: item.key }, `${item.status}/${item.days}: body retained`);
        assert.deepEqual(current.accessPolicy, { reads: [] }, `${item.status}/${item.days}: policy retained`);
      }
      const claimed = await repo.claimRequest(principal, item.key, hash, 'execute');
      assert.equal(claimed.started, false, 'retention never makes an old request executable again');
      assert.equal(claimed.request.id, item.id);
      checks.push(`request:${item.status}:${item.days}:${item.policyOnly ? 'policy-only' : 'body'}:retention-and-no-replay`);
    }
    const commit = await repo.claimRequest(principal, randomUUID(), hash, 'commit');
    for (const item of plans) {
      const { plan, steps } = await repo.getPlan(principal, item.id);
      const shouldPrune = item.days > 30 && terminal.includes(item.status);
      if (shouldPrune) {
        assert.deepEqual(plan.document, { formatVersion: 1, retained: false });
        assert.equal(steps[0]!.result, null);
        assert.equal(steps[0]!.error, null);
        const claim = await repo.claimCommit(principal, item.id, hash, 1, commit.request);
        assert.equal(claim.started, false, 'expired plan document never allows plan replay');
        await assert.rejects(repo.claimStep(item.step, item.id, generation), { code: 'STEP_NOT_STARTABLE' });
      } else {
        assert.deepEqual(plan.document, { formatVersion: 1, steps: [{ parameters: { preserved: true } }] });
        assert.deepEqual(steps[0]!.result, { saved: true });
        assert.deepEqual(steps[0]!.error, { code: 'FIXTURE' });
      }
      checks.push(`plan:${item.status}:${item.days}:retention${shouldPrune ? '-and-no-replay' : ''}`);
    }
    const cancellations = await sql`select request_key from code_cancel where member_id=${principal.memberId}::uuid`;
    assert.deepEqual(cancellations.map(row => row.request_key), [liveCancel]);
    checks.push('expired-cancellation-removed-live-cancellation-retained');
    await repo.pruneCodeHistory();
    assert.deepEqual((await repo.getPlan(principal, plans[0]!.id)).plan.document, { formatVersion: 1, retained: false });
    checks.push('prune-idempotent');
  });
  return checks;
}

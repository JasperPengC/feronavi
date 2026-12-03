import { and, eq } from "drizzle-orm";
import { db, sql } from "../../db/index.ts";
import { codeRequest, codePlan, codeStep } from "../../db/schema.ts";
import type { CodeJson, CodeSafeError, CodePlanDocument, CodePlanStatus, CodeStepStatus, CodeVerificationStatus } from "../../shared/code-mode.ts";
import { CODE_LIMITS, CodeModeError } from "../application/code-mode/limits.ts";
import { encodeCodeJson } from "../application/code-mode/json.ts";
import type { CodeRecordPolicy } from "../application/code-mode/types.ts";
import { assistantCodeRequestId } from "../application/code-mode/identity.ts";

export interface CodePrincipal { memberId: string; origin: "token" | "assistant"; credentialScope: string; projectIds: string[] }
export type CodeRequestRow = typeof codeRequest.$inferSelect;
export type CodePlanRow = typeof codePlan.$inferSelect;
const identity = (who: CodePrincipal, requestId: string) => and(eq(codeRequest.memberId, who.memberId), eq(codeRequest.origin, who.origin), eq(codeRequest.credentialScope, who.credentialScope), eq(codeRequest.requestKey, requestId));
async function subjectLock(who: CodePrincipal) { await sql`select pg_advisory_xact_lock(hashtextextended(${'code-mode:' + who.memberId},0))`; }
export async function currentGeneration() {
  const [row] = await sql<{ generation: string }[]>`select generation from code_control where id='current'`;
  if (!row) throw new CodeModeError("GENERATION_UNAVAILABLE");
  return row.generation;
}
export async function assertGeneration(generation: string, lock = false) {
  const [row] = lock
    ? await sql`select generation from code_control where id='current' and generation=${generation}::uuid for share`
    : await sql`select generation from code_control where id='current' and generation=${generation}::uuid`;
  if (!row) throw new CodeModeError("GENERATION_CHANGED");
}
async function reserveControl(who: CodePrincipal) {
  const rows = await sql`insert into code_subject(member_id,window_at,controls) values (${who.memberId}::uuid,now(),1)
    on conflict(member_id) do update set
      window_at=case when code_subject.window_at<=now()-interval '1 minute' then now() else code_subject.window_at end,
      controls=case when code_subject.window_at<=now()-interval '1 minute' then 1 else code_subject.controls+1 end
    where code_subject.window_at<=now()-interval '1 minute' or code_subject.controls<${CODE_LIMITS.controlsPerMinute}
    returning member_id`;
  if (!rows.length) throw new CodeModeError("RATE_LIMITED");
}
export async function reserveSearch(who: CodePrincipal) { await db.transaction(async () => { await subjectLock(who); await reserveControl(who); }); }
/** Called under message completion; only terminal host records can be associated. */
export async function validateAssistantExecutions(who: CodePrincipal, links: NonNullable<import("../../shared/rag.ts").RagChatResult["codeExecutions"]>) {
  if (who.origin !== "assistant" || links.length > 32) throw new CodeModeError("VALIDATION");
  for (const link of links) {
    const request = await getRequest(who, link.requestId);
    if (request.id !== link.executionId || request.kind !== "execute" || !["completed", "failed", "cancelled"].includes(request.status)) throw new CodeModeError("CONFLICT");
    if (!link.plan) {
      const [existing] = await db.select({ id: codePlan.id }).from(codePlan).where(eq(codePlan.requestId, request.id)).limit(1);
      if (existing) throw new CodeModeError("CONFLICT");
    }
    if (link.plan) {
      if (request.status !== "completed") throw new CodeModeError("CONFLICT");
      const { plan } = await getPlan(who, link.plan.planId);
      if (plan.requestId !== request.id || plan.hash !== link.plan.hash || plan.version !== link.plan.version || plan.status !== "prepared") throw new CodeModeError("CONFLICT");
    }
  }
}
export async function discardAssistantPlans(who: CodePrincipal, links: NonNullable<import("../../shared/rag.ts").RagChatResult["codeExecutions"]>) {
  for (const link of links) if (link.plan) {
    await sql`update code_plan p set status='cancelled',updated_at=now() from code_request r where p.request_id=r.id
      and p.id=${link.plan.planId}::uuid and p.status='prepared' and r.member_id=${who.memberId}::uuid
      and r.origin=${who.origin} and r.credential_scope=${who.credentialScope}`;
    await sql`update code_step set status='cancelled',ended_at=now() where plan_id=${link.plan.planId}::uuid
      and status='pending' and exists(select 1 from code_plan where id=${link.plan.planId}::uuid and status='cancelled')`;
  }
}
/** Completion/cancellation owns the message, even when a late model failure leaves no reply links. */
export async function discardAssistantMessagePlans(memberId: string, conversationId: string, messageRequestId?: string) {
  const keys = messageRequestId ? Array.from({ length: 32 }, (_, index) => assistantCodeRequestId(`${conversationId}:${messageRequestId}`, index + 1)) : null;
  await db.transaction(async () => {
    const changed = await sql<{ id: string }[]>`update code_plan p set status='cancelled',updated_at=now() from code_request r where p.request_id=r.id
      and p.status='prepared' and r.member_id=${memberId}::uuid and r.origin='assistant'
      and split_part(r.credential_scope,':',1)=${conversationId} and (${keys === null} or r.request_key=any(${keys ?? []}::text[])) returning p.id`;
    for (const { id } of changed) await sql`update code_step set status='cancelled',ended_at=now() where plan_id=${id}::uuid and status='pending'`;
  });
}
export async function rejectPlan(who: CodePrincipal, id: string, hash: string, version: number) {
  return db.transaction(async () => {
    await subjectLock(who); await reserveControl(who);
    const existing = await getPlan(who, id);
    if (existing.plan.hash !== hash || existing.plan.version !== version) throw new CodeModeError("CONFLICT");
    await sql`update code_plan set status='cancelled',updated_at=now() where id=${id}::uuid and status='prepared'`;
    const current = await getPlan(who,id);
    if (current.plan.status !== "cancelled") throw new CodeModeError("CONFLICT");
    await sql`update code_step set status='cancelled',ended_at=now() where plan_id=${id}::uuid and status='pending'`;
    return current.plan.status;
  });
}
export async function planExecutionRequest(who: CodePrincipal, id: string) {
  const { plan } = await getPlan(who,id);
  if (!plan.executionRequestId) return null;
  const [request] = await db.select().from(codeRequest).where(and(eq(codeRequest.id,plan.executionRequestId),eq(codeRequest.memberId,who.memberId),eq(codeRequest.origin,who.origin),eq(codeRequest.credentialScope,who.credentialScope))).limit(1);
  return request ?? null;
}
export async function claimRequest(who: CodePrincipal, requestId: string, hash: string, kind: "execute" | "commit") {
  if (!requestId || requestId.length > 128 || !/^[a-f0-9]{64}$/u.test(hash)) throw new CodeModeError("VALIDATION");
  return db.transaction(async () => {
    await subjectLock(who);
    await recoverExpiredLeases();
    await reserveControl(who);
    const [existing] = await db.select().from(codeRequest).where(identity(who, requestId)).limit(1);
    if (existing) {
      if (existing.requestHash !== hash || existing.kind !== kind) throw new CodeModeError("CONFLICT");
      return { started: false, request: existing };
    }
    const generation = await currentGeneration();
    await sql`delete from code_cancel where member_id=${who.memberId}::uuid and expires_at<=now()`;
    const cancelled = await sql`select request_key from code_cancel where member_id=${who.memberId}::uuid and origin=${who.origin}
      and credential_scope=${who.credentialScope} and request_key=${requestId} and expires_at>now()`;
    if (!cancelled.length) {
      const [capacity] = await sql<{ count: number }[]>`select count(*)::int as count from code_lease where member_id=${who.memberId}::uuid
        and generation=${generation}::uuid and expires_at>now()`;
      if (capacity!.count >= CODE_LIMITS.subjectActive) throw new CodeModeError("CAPACITY_EXCEEDED");
    }
    const [request] = await db.insert(codeRequest).values({ memberId: who.memberId, origin: who.origin, credentialScope: who.credentialScope,
      requestKey: requestId, requestHash: hash, kind, generation, projectIds: who.projectIds,
      status: cancelled.length ? "cancelled" : "running", cancelRequested: !!cancelled.length,
      endedAt: cancelled.length ? new Date() : null,
    }).returning();
    if (!cancelled.length) await sql`insert into code_lease(request_id,member_id,generation,expires_at)
      values (${request!.id}::uuid,${who.memberId}::uuid,${generation}::uuid,now()+interval '90 seconds')`;
    return { started: !cancelled.length, request: request! };
  });
}
export async function getRequest(who: CodePrincipal, requestId: string, lock = false): Promise<CodeRequestRow> {
  const query = db.select().from(codeRequest).where(identity(who, requestId)).limit(1);
  const [row] = await (lock ? query.for("update") : query);
  if (!row) throw new CodeModeError("NOT_FOUND", "执行记录不存在或不可访问");
  return row;
}
export async function renewLease(id: string, generation: string) {
  await sql`update code_lease set expires_at=now()+interval '90 seconds' where request_id=${id}::uuid and generation=${generation}::uuid
    and generation=(select generation from code_control where id='current')`;
}
export async function finishRequest(id: string, generation: string, status: string, reply: CodeJson | null, error: CodeSafeError | null = null, policy?: CodeRecordPolicy | null) {
  if (reply !== null) encodeCodeJson(reply, { bytes: CODE_LIMITS.envelopeBytes });
  if (policy) encodeCodeJson(policy, { bytes: CODE_LIMITS.planBytes });
  await db.transaction(async () => {
    await sql`update code_request set status=${status},reply=${JSON.stringify(reply)}::jsonb,error=${JSON.stringify(error)}::jsonb,
      access_policy=coalesce(${JSON.stringify(policy ?? null)}::jsonb,access_policy),ended_at=now(),updated_at=now()
      where id=${id}::uuid and generation=${generation}::uuid and status='running'
      and generation=(select generation from code_control where id='current')`;
    await sql`delete from code_lease where request_id=${id}::uuid and generation=${generation}::uuid`;
  });
}
/** Lost executors become unknown; a lease is never permission to replay a write. */
export async function recoverExpiredLeases() {
  return db.transaction(async () => {
    await sql`update code_plan set status='expired',updated_at=now() where status='prepared' and expires_at<=now()`;
    await sql`update code_step set status='cancelled',ended_at=now() where status='pending' and plan_id in(select id from code_plan where status='expired')`;
    const expired = await sql<{ request_id: string }[]>`select request_id from code_lease where expires_at<=now() order by expires_at limit 100 for update skip locked`;
    for (const { request_id: id } of expired) {
      await sql`update code_request set status='unknown',updated_at=now() where id=${id}::uuid and status='running'`;
      await sql`update code_plan set status='unknown',updated_at=now() where execution_request_id=${id}::uuid and status='committing'`;
      await sql`update code_step set status='unknown',verification='unverified' where status='running'
        and plan_id in(select id from code_plan where execution_request_id=${id}::uuid)`;
      await sql`delete from code_lease where request_id=${id}::uuid`;
    }
    return expired.length;
  });
}
export async function pruneCodeHistory() {
  await db.transaction(async () => {
    await sql`update code_request set reply=null,error=null,access_policy=null where status in('completed','failed','cancelled')
      and ended_at<now()-interval '30 days' and (reply is not null or error is not null or access_policy is not null)`;
    await sql`update code_step set result=null,error=null where plan_id in(select id from code_plan
      where status in('succeeded','partially_succeeded','blocked','failed','cancelled','expired','superseded')
      and updated_at<now()-interval '30 days')`;
    await sql`update code_plan set document='{"formatVersion":1,"retained":false}'::jsonb where
      status in('succeeded','partially_succeeded','blocked','failed','cancelled','expired','superseded')
      and updated_at<now()-interval '30 days' and document->>'retained' is distinct from 'false'`;
    await sql`delete from code_cancel where expires_at<=now()`;
  });
}
export async function cancelRequest(who: CodePrincipal, requestId: string) {
  if (!requestId || requestId.length > 128) throw new CodeModeError("VALIDATION");
  return db.transaction(async () => {
    await subjectLock(who); await reserveControl(who);
    const [row] = await db.select().from(codeRequest).where(identity(who, requestId)).limit(1);
    if (row) {
      const changed = row.status === "running" ? await db.update(codeRequest).set({ cancelRequested: true, updatedAt: new Date() }).where(and(eq(codeRequest.id,row.id),eq(codeRequest.status,"running"))).returning() : [];
      return { accepted: !!changed.length, prevented: false, status: (changed[0] ?? await getRequest(who,requestId)).status };
    }
    await sql`delete from code_cancel where member_id=${who.memberId}::uuid and expires_at<=now()`;
    await sql`insert into code_cancel(member_id,origin,credential_scope,request_key,expires_at)
      values (${who.memberId}::uuid,${who.origin},${who.credentialScope},${requestId},now()+interval '2 minutes')
      on conflict(member_id,origin,credential_scope,request_key) do update set expires_at=excluded.expires_at`;
    return { accepted: true, prevented: false, status: "cancellation_requested" };
  });
}
export async function invalidateGeneration() {
  return db.transaction(async () => {
    const [control] = await sql<{ generation: string }[]>`insert into code_control(id,generation,updated_at) values ('current',gen_random_uuid(),now())
      on conflict(id) do update set generation=excluded.generation,updated_at=excluded.updated_at returning generation`;
    await sql`update code_request set status='unknown',updated_at=now() where status='running'`;
    await sql`update code_plan set status=case when status='prepared' then 'expired' else 'unknown' end,updated_at=now() where status in ('prepared','committing')`;
    await sql`update code_step set status='unknown',verification='unverified' where status='running'`;
    await sql`delete from code_lease`;
    return control!.generation;
  });
}
export async function savePreparedPlan(who: CodePrincipal, request: CodeRequestRow, document: CodePlanDocument, hash: string) {
  encodeCodeJson(document, { bytes: CODE_LIMITS.planBytes });
  return db.transaction(async () => {
    await assertGeneration(request.generation, true);
    const current = await getRequest(who, request.requestKey, true);
    if (current.id !== request.id || current.status !== "running" || current.cancelRequested) throw new CodeModeError("CANCELLED");
    const [plan] = await db.insert(codePlan).values({ id: document.id, requestId: request.id, generation: request.generation,
      document: document as unknown as CodeJson, hash, version: document.version, expiresAt: new Date(document.expiresAt),
    }).returning();
    await db.insert(codeStep).values(document.steps.map((step, ordinal) => ({ id: step.stepId, planId: document.id, ordinal, toolName: step.toolName })));
    return plan!;
  });
}
export async function getPlan(who: CodePrincipal, id: string) {
  const [row] = await db.select({ plan: codePlan, request: codeRequest }).from(codePlan).innerJoin(codeRequest, eq(codePlan.requestId, codeRequest.id))
    .where(and(eq(codePlan.id, id), eq(codeRequest.memberId, who.memberId), eq(codeRequest.origin, who.origin), eq(codeRequest.credentialScope, who.credentialScope))).limit(1);
  if (!row) throw new CodeModeError("NOT_FOUND", "计划不存在或不可访问");
  const steps = await db.select().from(codeStep).where(eq(codeStep.planId, id)).orderBy(codeStep.ordinal);
  return { ...row, steps };
}
export async function claimCommit(who: CodePrincipal, id: string, hash: string, version: number, request: CodeRequestRow) {
  return db.transaction(async () => {
    const existing = await getPlan(who, id);
    if (existing.plan.hash !== hash || existing.plan.version !== version) throw new CodeModeError("CONFLICT");
    if (existing.plan.generation !== await currentGeneration()) throw new CodeModeError("GENERATION_CHANGED");
    const rows = await sql`update code_plan set status='committing',execution_request_id=${request.id}::uuid,updated_at=now()
      where id=${id}::uuid and status='prepared' and expires_at>now() and hash=${hash} and version=${version}
      and generation=(select generation from code_control where id='current') returning id`;
    const current = await getPlan(who, id);
    if (!rows.length && current.plan.status === "prepared") throw new CodeModeError("PLAN_EXPIRED");
    return { started: !!rows.length, ...current };
  });
}
export async function claimStep(id: string, planId: string, generation: string) {
  const rows = await sql`update code_step s set status='running',started_at=now() where s.id=${id}::uuid and s.plan_id=${planId}::uuid and s.status='pending'
    and exists(select 1 from code_plan p join code_request r on r.id=p.execution_request_id where p.id=s.plan_id and p.status='committing'
      and p.generation=${generation}::uuid and p.generation=(select generation from code_control where id='current')
      and r.status='running' and not r.cancel_requested)
    and not exists(select 1 from code_step previous where previous.plan_id=s.plan_id and previous.ordinal<s.ordinal and (previous.status<>'succeeded' or previous.verification<>'verified')) returning id`;
  if (!rows.length) throw new CodeModeError("STEP_NOT_STARTABLE");
}
export async function finishStep(id: string, generation: string, status: CodeStepStatus, verification: CodeVerificationStatus, result: CodeJson | null, error: CodeSafeError | null = null) {
  if (result !== null) encodeCodeJson(result, { bytes: CODE_LIMITS.toolResultBytes });
  return db.transaction(async () => {
    await assertGeneration(generation, true);
    const changed = await sql`update code_step s set status=${status},verification=${verification},result=${JSON.stringify(result)}::jsonb,
      error=${JSON.stringify(error)}::jsonb,ended_at=now() where s.id=${id}::uuid and s.status='running'
      and exists(select 1 from code_plan p where p.id=s.plan_id and p.generation=${generation}::uuid) returning id`;
    return !!changed.length;
  });
}
export async function finishPlan(id: string, generation: string, status: CodePlanStatus) {
  await db.transaction(async () => {
    const rows = await sql`update code_plan set status=${status},updated_at=now() where id=${id}::uuid and generation=${generation}::uuid
      and status='committing' and generation=(select generation from code_control where id='current') returning id`;
    if (!rows.length) throw new CodeModeError("PLAN_STATE_CHANGED");
    await sql`update code_step set status='cancelled',ended_at=now() where plan_id=${id}::uuid and status='pending'`;
  });
}

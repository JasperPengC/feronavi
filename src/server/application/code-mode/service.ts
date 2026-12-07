import { createHash, randomUUID } from "node:crypto";
import { db } from "../../../db/index.ts";
import type { CodeCommitInput, CodeExecuteInput, CodeJson, CodePlanDocument, CodePlanReference, CodePlanState, CodePlanStatus, CodeReply, CodeSearchInput } from "../../../shared/code-mode.ts";
import * as repository from "../../repos/code-mode.repo.ts";
import { codeStepExecutor } from "./plans.ts";
import { CodeExecutionContext, safeCodeError, withCodeContext } from "./context.ts";
import { encodeCodeJson, hashCodeJson } from "./json.ts";
import { CODE_LIMITS, CodeModeError } from "./limits.ts";
import { codeToolExclusion, searchCodeTools } from "./catalogue.ts";
import { runCodeSandbox } from "./sandbox.ts";
import type { CodeAccess, CodeStepExecutor, CodeRecordPolicy } from "./types.ts";

function responseLimit(value?: number) {
  if (value !== undefined && (!Number.isSafeInteger(value) || value < 1024)) throw new CodeModeError("VALIDATION");
  return Math.min(value ?? CODE_LIMITS.envelopeBytes, CODE_LIMITS.envelopeBytes);
}
function planReference(document: CodePlanDocument, hash: string): CodePlanReference {
  const reference = { planId: document.id, version: document.version, hash, expiresAt: document.expiresAt,
    uri: `feronavi://code/plans/${document.id}`, preview: document.steps.map(step => ({ stepId: step.stepId, title: step.title.slice(0, 240), toolName: step.toolName })) };
  encodeCodeJson(reference.preview, { bytes: CODE_LIMITS.previewBytes });
  return reference;
}
function snapshot(row: repository.CodeRequestRow): CodeReply {
  if (row.reply) return row.reply as unknown as CodeReply;
  return { version: 1, result: row.error as unknown as CodeJson ?? null, facts: [], plan: null,
    execution: { executionId: row.id, requestId: row.requestKey, status: row.status, calls: 0, incomplete: row.status !== "completed" } };
}
function replyFor(row: repository.CodeRequestRow, context: CodeExecutionContext, result: CodeJson, status: string, plan: CodePlanReference | null = null): CodeReply {
  return { version: 1, result, facts: [...context.facts], plan,
    execution: { executionId: row.id, requestId: row.requestKey, status, calls: context.budget.used, incomplete: context.incomplete } };
}
function planSummary(id: string, steps: Awaited<ReturnType<typeof repository.getPlan>>["steps"]): CodeJson {
  return { planId: id, stateUri: `feronavi://code/plans/${id}`,
    succeeded: steps.filter(step => step.status === "succeeded" && step.verification === "verified").length,
    steps: steps.map(step => ({ stepId: step.id, status: step.status, verification: step.verification })) };
}
function planState(current: Awaited<ReturnType<typeof repository.getPlan>>): CodePlanState {
  const document = current.plan.document as unknown as CodePlanDocument;
  return { version: 1, document: document.steps ? document : null, hash: current.plan.hash, status: current.plan.status,
    steps: current.steps.map(step => ({ stepId: step.id, status: step.status, verification: step.verification, result: step.result, error: step.error,
      startedAt: step.startedAt?.toISOString() ?? null, endedAt: step.endedAt?.toISOString() ?? null })) };
}

/** Repository and strategy injection allows fault tests without replacing the business registry. */
export function createCodeModeService(store = repository, executor: CodeStepExecutor = codeStepExecutor) {
  async function readRequest(access: CodeAccess, id: string, control = true) {
    await access.check();
    if (control) await store.reserveSearch(access.principal);
    const row = await store.getRequest(access.principal, id);
    const reply = snapshot(row);
    // Internal verification reads use resource ACLs, not the caller's direct
    // tool grants. The persisted policy below still rechecks every resource.
    const toolNames = reply.facts.filter(fact => fact.phase !== "verify").map(fact => fact.toolName);
    const recovery = await access.revalidateRecord(row.projectIds ?? [], toolNames, row.reply ? { policy: row.accessPolicy, ...(row.status === "failed" ? { recoverReads: true } : {}) } : undefined);
    if (recovery && row.status === "failed") {
      const recovered = { ...reply, recovery };
      try { encodeCodeJson(recovered, { bytes: CODE_LIMITS.envelopeBytes }); return recovered; }
      catch { return { ...reply, recovery: { complete: false, reads: [] } }; }
    }
    return reply;
  }
  async function readPlan(access: CodeAccess, id: string, control = true): Promise<CodePlanState> {
    await access.check();
    if (control) await store.reserveSearch(access.principal);
    const current = await store.getPlan(access.principal, id);
    const state = planState(current);
    await access.revalidateRecord(current.request.projectIds, current.steps.map(step => step.toolName), state.document ? { policy: current.request.accessPolicy, plan: state } : undefined);
    return state;
  }
  async function cancel(access: CodeAccess, id: string) {
    await access.check();
    return store.cancelRequest(access.principal, id);
  }
  function heartbeat(access: CodeAccess, row: repository.CodeRequestRow, controller?: AbortController) {
    const timer = setInterval(() => {
      void (async () => {
        await store.renewLease(row.id, row.generation);
        if (controller && (await store.getRequest(access.principal, row.requestKey)).cancelRequested) controller.abort();
      })().catch(() => controller?.abort());
    }, 1000);
    timer.unref();
    return () => clearInterval(timer);
  }
  async function execute(access: CodeAccess, input: CodeExecuteInput, context = new CodeExecutionContext(), signal?: AbortSignal): Promise<CodeReply> {
    await access.check();
    const actorPolicyHash = await access.actorPolicyHash();
    context.bindActorPolicy(actorPolicyHash);
    const bytes = responseLimit(input.responseBytes);
    if (typeof input.code !== "string" || Buffer.byteLength(input.code) > CODE_LIMITS.sourceBytes) throw new CodeModeError("SOURCE_LIMIT_EXCEEDED");
    encodeCodeJson(input.input ?? null, { bytes: CODE_LIMITS.inputBytes });
    const claim = await store.claimRequest(access.principal, input.requestId, hashCodeJson(input), "execute");
    if (!claim.started) return readRequest(access, input.requestId, false);
    const row = claim.request, controller = new AbortController();
    const stop = heartbeat(access, row, controller);
    let deferred = false;
    const steps: CodePlanDocument["steps"] = [];
    let proposals: Promise<unknown> = Promise.resolve();
    try {
      const sandbox = await withCodeContext(context, () => runCodeSandbox({ code: input.code, input: input.input,
        readSchema: name => {
          const tool = access.tools.find(tool => tool.name === name && tool.kind === "read");
          return tool ? access.outputSchema?.(tool) : undefined;
        },
        signal: signal ? AbortSignal.any([signal, controller.signal]) : controller.signal,
        call: async (name, parameters, operationSignal) => {
          const end = context.begin();
          try {
            operationSignal.throwIfAborted();
            const tool = access.tools.find(tool => tool.name === name && tool.kind === "read");
            if (!tool || codeToolExclusion(tool) || !await access.canDiscover(tool)) {
              context.budget.reserve();
              throw new CodeModeError("FORBIDDEN");
            }
            const value = await access.read(name, parameters);
            return value;
          }
          catch (error) { context.record(name, parameters, null, error); throw error; }
          finally { end(); }
        },
        propose: (name, parameters, operationSignal) => {
          const end = context.begin();
          const next = proposals.then(async () => {
            try {
              operationSignal.throwIfAborted();
              context.budget.reserve();
              if (steps.length >= CODE_LIMITS.steps) throw new CodeModeError("PLAN_LIMIT_EXCEEDED");
              const step = await executor.prepare(access, name, parameters, steps);
              operationSignal.throwIfAborted();
              steps.push(step);
              return { stepId: step.stepId };
            } catch (error) { context.record(name, parameters, null, error, "prepare"); throw error; }
            finally { end(); }
          });
          proposals = next.catch(() => {});
          return next;
        },
      }));
      if (context.pending) throw new CodeModeError("HOST_OPERATION_PENDING");
      await proposals;
      await context.drain();
      await access.check();
      if (actorPolicyHash !== await access.actorPolicyHash()) throw new CodeModeError("POLICY_CHANGED");
      await store.assertGeneration(row.generation);
      if ((await store.getRequest(access.principal, input.requestId)).cancelRequested) throw new CodeModeError("CANCELLED");
      let document: CodePlanDocument | undefined, reference: CodePlanReference | null = null;
      if (steps.length) {
        document = { formatVersion: 1, id: randomUUID(), version: 1, generation: row.generation, ...access.principal,
          expiresAt: new Date(Date.now() + CODE_LIMITS.planTtlMs).toISOString(),
          sourceHash: createHash("sha256").update(input.code).digest("hex"), steps };
        encodeCodeJson(document, { bytes: CODE_LIMITS.planBytes });
        reference = planReference(document, hashCodeJson(document));
      }
      const policy: CodeRecordPolicy = { version: 1, actorPolicyHash, reads: [...context.reads] };
      encodeCodeJson(policy, { bytes: CODE_LIMITS.planBytes });
      // A script can keep aggregating after its last read. Reuse the history
      // policy check before disclosing those earlier results or saving a plan.
      // Its host reads remain inside the same bounded execution context.
      await withCodeContext(context, () => access.revalidateRecord(access.principal.projectIds,
        [...new Set([...context.facts.map(fact => fact.toolName), ...steps.map(step => step.toolName)])],
        { policy, ...(document ? { plan: { document, steps: steps.map(step => ({ stepId: step.stepId, status: "pending", verification: "unverified", result: null, error: null, startedAt: null, endedAt: null })) } } : {}) }));
      if (signal?.aborted || controller.signal.aborted) throw new CodeModeError("CANCELLED");
      if ((await store.getRequest(access.principal, input.requestId)).cancelRequested) throw new CodeModeError("CANCELLED");
      const reply = replyFor(row, context, sandbox.result, "completed", reference);
      encodeCodeJson(reply, { bytes });
      // Never create a confirmable plan until the entire response has passed its limits.
      await db.transaction(async () => {
        if (document && reference) await store.savePreparedPlan(access.principal, row, document, reference.hash);
        await store.finishRequest(row.id, row.generation, "completed", reply as unknown as CodeJson, null, policy);
      });
      return reply;
    } catch (error) {
      context.markIncomplete();
      const safe = safeCodeError(error, "execute");
      controller.abort();
      const finish = async () => {
        await context.drain();
        const status = safe.code === "CANCELLED" ? "cancelled" : "failed";
        let reply = replyFor(row, context, null, status);
        let policy: CodeRecordPolicy = { version: 1, actorPolicyHash, reads: [...context.reads] };
        reply.execution.incomplete = true;
        try {
          encodeCodeJson(policy, { bytes: CODE_LIMITS.planBytes });
          encodeCodeJson(reply, { bytes: CODE_LIMITS.envelopeBytes });
        } catch {
          // Failed reads can still reveal counts and coverage. Never retain
          // those facts without the complete resource policy needed to read them.
          reply = { ...reply, facts: [] };
          policy = { version: 1, actorPolicyHash, reads: [] };
        }
        await store.finishRequest(row.id, row.generation, status, reply as unknown as CodeJson, { ...safe, recordId: row.id }, policy);
      };
      if (context.pending) {
        deferred = true;
        void finish().catch(() => { console.warn("[code-mode] deferred receipt unavailable", { executionId: row.id }); }).finally(stop);
      } else await finish();
      throw new CodeModeError(safe.code, safe.message, safe.phase, safe.jsonIssue, safe.schemaIssue);
    } finally { if (!deferred) stop(); }
  }
  async function commit(access: CodeAccess, input: CodeCommitInput): Promise<CodeReply> {
    await access.check();
    if (input.userConfirmed !== true || !Number.isSafeInteger(input.version)) throw new CodeModeError("CONFIRMATION_REQUIRED");
    const claim = await store.claimRequest(access.principal, input.requestId, hashCodeJson(input), "commit");
    if (!claim.started) return readRequest(access, input.requestId, false);
    const row = claim.request, context = new CodeExecutionContext(), stop = heartbeat(access, row);
    try {
      const existing = await store.getPlan(access.principal, input.planId);
      const document = existing.plan.document as unknown as CodePlanDocument;
      // Commits disclose only a state summary. Each step
      // checks resources and before-state under its transaction immediately
      // before mutation; replaying all preparation reads here duplicates that
      // work and can reject even one bounded step. A completed deletion may
      // also make its original detail unreadable. Full plan resources retain
      // their content recheck; this summary contains no original business data.
      const summaryPolicy = existing.request.accessPolicy ? { ...existing.request.accessPolicy, reads: [] } : null;
      const content = { policy: summaryPolicy };
      await withCodeContext(context, () => access.revalidateRecord(existing.request.projectIds, existing.steps.map(step => step.toolName), content));
      if (existing.plan.status === "prepared" && document.steps.reduce((total, step) => total + executor.commitCost(step), 0) > context.budget.remaining) throw new CodeModeError("CALL_BUDGET_EXCEEDED");
      const plan = await store.claimCommit(access.principal, input.planId, input.hash, input.version, row);
      if (!plan.started) {
        const reply: CodeReply = { ...replyFor(row, context, planSummary(input.planId, plan.steps), plan.plan.status), facts: [] };
        reply.execution.incomplete ||= plan.plan.status !== "succeeded";
        await store.finishRequest(row.id, row.generation, "completed", reply as unknown as CodeJson, null, summaryPolicy);
        return reply;
      }
      const outputs = new Map<string, { verified: boolean; value: unknown }>();
      let status: CodePlanStatus = "succeeded", succeeded = 0;
      for (const step of document.steps) {
        if ((await store.getRequest(access.principal, input.requestId)).cancelRequested) { status = succeeded ? "partially_succeeded" : "cancelled"; break; }
        try { await store.claimStep(step.stepId, document.id, row.generation); }
        catch {
          status = (await store.getRequest(access.principal,input.requestId)).cancelRequested ? (succeeded ? "partially_succeeded" : "cancelled") : "unknown";
          break;
        }
        try {
          const result = await withCodeContext(context, () => db.transaction(async () => {
            await store.assertGeneration(row.generation, true);
            const executed = await executor.execute(access, step, outputs, context);
            const saved = { output: executed.output, receipt: executed.receipt } as CodeJson;
            const savedReceipt = await store.finishStep(step.stepId, row.generation, executed.approvalPending ? "approval_pending" : "succeeded",
              executed.approvalPending ? "unverified" : "verified", saved);
            if (!savedReceipt) throw new CodeModeError("STEP_STATE_CHANGED");
            return executed;
          }));
          if (result.approvalPending) { status = "blocked"; break; }
          outputs.set(step.stepId, { verified: true, value: result.output });
          succeeded++;
        } catch (error) {
          // A lost acknowledgement can follow a committed transaction. Read its durable receipt before classifying it.
          const persisted = (await store.getPlan(access.principal, document.id)).steps.find(saved => saved.id === step.stepId);
          if (persisted?.status === "succeeded" && persisted.verification === "verified" && persisted.result) {
            const saved = persisted.result as { output: CodeJson };
            outputs.set(step.stepId, { verified: true, value: saved.output });
            succeeded++;
            continue;
          }
          if (persisted?.status === "approval_pending") { status = "blocked"; break; }
          if (persisted?.status === "unknown") { status = "unknown"; break; }
          const safe = safeCodeError(error, "commit");
          const known = error instanceof CodeModeError || (error && typeof error === "object" && "code" in error && ["VALIDATION", "CONFLICT", "VERSION_CONFLICT", "FORBIDDEN", "NOT_FOUND", "BLOCKED_BY_PREREQUISITE"].includes(String(error.code)));
          status = known ? (succeeded ? "partially_succeeded" : "failed") : "unknown";
          await store.finishStep(step.stepId, row.generation, known ? "failed" : "unknown", "unverified", null, safe);
          break;
        }
      }
      try { await store.finishPlan(document.id, row.generation, status); }
      catch (error) {
        const persisted = await store.getPlan(access.principal, document.id);
        if (persisted.plan.status === "committing") throw error;
        status = persisted.plan.status;
      }
      const persisted = await store.getPlan(access.principal, document.id);
      // Lightweight status has no resource read policy. Keep business-derived
      // sizes, pagination and parameter hashes behind the full plan's live ACL.
      let reply: CodeReply = { ...replyFor(row, context, planSummary(document.id, persisted.steps), status), facts: [] };
      reply.execution.incomplete ||= status !== "succeeded";
      try { encodeCodeJson(reply, { bytes: CODE_LIMITS.envelopeBytes }); }
      catch { reply = { ...reply, result: null, facts: [], execution: { ...reply.execution, incomplete: true } }; }
      await store.finishRequest(row.id, row.generation, status === "unknown" ? "unknown" : "completed", reply as unknown as CodeJson, null, summaryPolicy);
      return reply;
    } catch (error) {
      await store.finishRequest(row.id, row.generation, "failed", null, safeCodeError(error, "commit"));
      throw error;
    } finally { stop(); }
  }
  return { execute, commit, readRequest, readPlan, cancel, reject: async (access: CodeAccess, id: string, hash: string, version: number) => {
    await access.check();
    await readPlan(access, id, false);
    await store.rejectPlan(access.principal,id,hash,version);
    return readPlan(access,id,false);
  }, search: async (access: CodeAccess, input: CodeSearchInput) => {
    await access.check(); await store.reserveSearch(access.principal);
    const reply = await searchCodeTools(access, input);
    await access.revalidateRecord([], [...reply.candidates, ...reply.contracts].map(tool => tool.name));
    return reply;
  } };
}
export const codeMode = createCodeModeService();

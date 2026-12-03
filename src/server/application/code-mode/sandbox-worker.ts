import { parentPort, workerData } from "node:worker_threads";
import type { QuickJSDeferredPromise, QuickJSHandle } from "quickjs-emscripten-core";
import { createCodeQuickJsModule } from "./sandbox-runtime.ts";
import { SANDBOX_BOOTSTRAP } from "./sandbox-bootstrap.ts";
import { CODE_LIMITS, CodeModeError, safeCodeJsonIssue } from "./limits.ts";
import { encodeCodeJson } from "./json.ts";
import type { HostReply, SandboxWorkerInput, WorkerReply } from "./protocol.ts";
import { ERROR_CODES } from "../../../shared/errors.ts";

const port = parentPort!;
const input = workerData as SandboxWorkerInput;
const quickjs = await createCodeQuickJsModule();
const runtime = quickjs.newRuntime();
runtime.setMemoryLimit(CODE_LIMITS.quickJsBytes);
runtime.setMaxStackSize(512 * 1024);
const context = runtime.newContext();
const deferred = new Map<number, QuickJSDeferredPromise>();
let nextId = 0, spent = 0, sliceStart = 0, executing = false, finished = false;
let evaluation: QuickJSHandle | undefined;
let tick: ReturnType<typeof setImmediate> | undefined;
runtime.setInterruptHandler(() => spent + (executing ? performance.now() - sliceStart : 0) >= input.executionMs);
function slice<T>(fn: () => T): T {
  executing = true; sliceStart = performance.now();
  try { return fn(); } finally { spent += performance.now() - sliceStart; executing = false; }
}
function finish(reply: WorkerReply) {
  if (finished) return;
  finished = true;
  if (tick) clearImmediate(tick);
  port.postMessage(reply);
  port.removeAllListeners("message");
  for (const promise of deferred.values()) if (promise.alive) promise.dispose();
  deferred.clear();
  evaluation?.dispose();
  context.dispose(); runtime.dispose(); port.close();
}
const allowedErrors = new Set([...ERROR_CODES, "SANDBOX_SCHEMA_FIELD_ERROR", "SANDBOX_MISSING_RETURN", "CONTRACT_REQUIRED", "POLICY_CHANGED", "PLAN_LIMIT_EXCEEDED", "INVALID_JSON", "JSON_LIMIT_EXCEEDED", "OUTPUT_LIMIT_EXCEEDED", "INVALID_MESSAGE", "INVALID_REFERENCE", "CAPACITY_EXCEEDED", "CALL_BUDGET_EXCEEDED", "HOST_CALL_FAILED"]);
function guestJsonIssue(error: QuickJSHandle) {
  const issue = slice(() => context.getProp(error, "jsonIssue"));
  const reason = slice(() => context.getProp(issue, "reason")), path = slice(() => context.getProp(issue, "path"));
  try {
    if (context.typeof(reason) !== "string" || context.typeof(path) !== "object") return;
    const reasonLength = slice(() => context.getProp(reason, "length")), length = slice(() => context.getProp(path, "length"));
    try {
      const size = context.getNumber(length);
      if (context.getNumber(reasonLength) > 24 || !Number.isSafeInteger(size) || size < 0 || size > 32) return;
      const slots: number[] = [];
      for (let i = 0; i < size; i++) {
        const item = slice(() => context.getProp(path, i));
        try { if (context.typeof(item) !== "number") return; slots.push(context.getNumber(item)); }
        finally { item.dispose(); }
      }
      return safeCodeJsonIssue({ reason: context.getString(reason), path: slots });
    } finally { reasonLength.dispose(); length.dispose(); }
  } finally { issue.dispose(); reason.dispose(); path.dispose(); }
}
function guestSchemaIssue(error: QuickJSHandle) {
  const issue = slice(() => context.getProp(error, "schemaIssueRef"));
  const read = slice(() => context.getProp(issue, "readId")), nodes = slice(() => context.getProp(issue, "nodes"));
  try {
    if (context.typeof(read) !== "number" || context.typeof(nodes) !== "object") return;
    const readId = context.getNumber(read), length = slice(() => context.getProp(nodes, "length"));
    try {
      const size = context.getNumber(length);
      if (!Number.isSafeInteger(readId) || readId < 1 || readId > CODE_LIMITS.calls + CODE_LIMITS.steps || !Number.isSafeInteger(size) || size < 1 || size > 32) return;
      const ids: number[] = [];
      for (let i = 0; i < size; i++) {
        const item = slice(() => context.getProp(nodes, i));
        try {
          if (context.typeof(item) !== "number") return;
          const id = context.getNumber(item);
          if (!Number.isSafeInteger(id) || id < 0 || id > CODE_LIMITS.nodes) return;
          ids.push(id);
        } finally { item.dispose(); }
      }
      return { readId, nodes: ids };
    } finally { length.dispose(); }
  } finally { issue.dispose(); read.dispose(); nodes.dispose(); }
}
function failGuest(error: QuickJSHandle) {
  const code = slice(() => context.getProp(error, "code")), message = slice(() => context.getProp(error, "message")), name = slice(() => context.getProp(error, "name")), phase = slice(() => context.getProp(error, "phase"));
  let safe: string;
  let safePhase: string | undefined;
  let schemaIssueRef: { readId: number; nodes: number[] } | undefined;
  let jsonIssue: import("../../../shared/code-mode.ts").CodeJsonIssue | undefined;
  try {
    const text = context.getString(message), requested = context.getString(code), category = context.getString(name);
    const requestedPhase = context.getString(phase);
    if (["parameters", "result"].includes(requestedPhase)) safePhase = requestedPhase;
    safe = spent >= input.executionMs || text === "interrupted" ? "SANDBOX_TIMEOUT"
      : /out of memory|allocation failed/i.test(text) ? "SANDBOX_MEMORY_EXCEEDED"
      : allowedErrors.has(requested) ? requested
      : category === "SyntaxError" ? "SANDBOX_SYNTAX_ERROR"
      : category === "TypeError" ? "SANDBOX_TYPE_ERROR"
      : category === "ReferenceError" ? "SANDBOX_REFERENCE_ERROR"
      : "SANDBOX_EXECUTION_FAILED";
    if (safe === "INVALID_JSON") jsonIssue = guestJsonIssue(error);
    if (safe === "SANDBOX_SCHEMA_FIELD_ERROR") schemaIssueRef = guestSchemaIssue(error);
  } finally { code.dispose(); message.dispose(); name.dispose(); phase.dispose(); error.dispose(); }
  finish({ type: "error", error: { code: safe, message: safe, ...(safePhase ? { phase: safePhase } : {}), ...(jsonIssue ? { jsonIssue } : {}), ...(schemaIssueRef ? { schemaIssueRef } : {}) } });
}
const host = context.newFunction("codeHost", payload => {
  const text = context.getString(payload);
  if (Buffer.byteLength(text) > CODE_LIMITS.argumentBytes) throw new CodeModeError("INVALID_MESSAGE");
  const message = JSON.parse(text);
  encodeCodeJson(message);
  if (++nextId > CODE_LIMITS.calls + CODE_LIMITS.steps) throw new CodeModeError("CALL_BUDGET_EXCEEDED");
  const promise = context.newPromise();
  deferred.set(nextId, promise);
  port.postMessage({ type: "call", id: nextId, ...message } satisfies WorkerReply);
  return promise.handle;
});
context.setProp(context.global, "__codeHost", host); host.dispose();
function pump() {
  tick = undefined;
  if (finished) return;
  try {
    const jobs = slice(() => runtime.executePendingJobs(64));
    if (jobs.error) { failGuest(jobs.error); return; }
    jobs.dispose();
    const state = slice(() => context.getPromiseState(evaluation!));
    if (state.type === "fulfilled") {
      const text = context.getString(state.value); state.value.dispose();
      const value = JSON.parse(text);
      encodeCodeJson(value, { bytes: CODE_LIMITS.resultBytes });
      finish({ type: "result", result: value });
    } else if (state.type === "rejected") failGuest(state.error);
    else if (spent >= input.executionMs) finish({ type: "error", error: { code: "SANDBOX_TIMEOUT", message: "SANDBOX_TIMEOUT" } });
    else if (runtime.hasPendingJob()) tick = setImmediate(pump);
  } catch (error) {
    finish({ type: "error", error: { code: error instanceof CodeModeError ? error.code : "SANDBOX_EXECUTION_FAILED", message: "代码运行失败" } });
  }
}
port.on("message", (reply: HostReply) => {
  if (finished || reply.type !== "response" || !Number.isSafeInteger(reply.id)) return;
  const promise = deferred.get(reply.id);
  if (!promise) return;
  try {
    const encoded = encodeCodeJson("error" in reply ? { error: reply.error } : { value: reply.value, readId: reply.id, ...(reply.shape ? { shape: reply.shape } : {}) }, { bytes: CODE_LIMITS.toolResultBytes + 1024 });
    const handle = context.newString(encoded);
    slice(() => promise.resolve(handle)); handle.dispose(); promise.dispose(); deferred.delete(reply.id);
    if (!tick) tick = setImmediate(pump);
  } catch { finish({ type: "error", error: { code: "INVALID_MESSAGE", message: "宿主响应无效" } }); }
});
const evaluated = slice(() => context.evalCode(`${SANDBOX_BOOTSTRAP}(JSON.parse(${JSON.stringify(encodeCodeJson(input.input))}), async (api,input) => { "use strict";\n${input.code}\n})`, "code-mode.js"));
if (evaluated.error) failGuest(evaluated.error);
else { evaluation = evaluated.value; pump(); }

import { Worker } from "node:worker_threads";
import type { CodeJson } from "../../../shared/code-mode.ts";
import { CODE_LIMITS, CodeModeError, safeCodeJsonIssue } from "./limits.ts";
import { encodeCodeJson } from "./json.ts";
import { codeCapacity } from "./budget.ts";
import type { HostReply, WorkerReply } from "./protocol.ts";
import { DomainError } from "../../../shared/errors.ts";
import { codeReadShape, codeSchemaIssue, type CodeReadShape } from "./read-shape.ts";

interface SandboxOptions {
  code: string; input?: unknown; signal?: AbortSignal;
  call(name: string, args: Record<string, unknown>, signal: AbortSignal): Promise<unknown>;
  readSchema?(name: string): Record<string, unknown> | undefined;
  propose(name: string, args: Record<string, unknown>, signal: AbortSignal): Promise<unknown>;
  executionMs?: number; wallMs?: number;
}
let hostCalls = 0;
export async function runCodeSandbox(options: SandboxOptions): Promise<{ result: CodeJson }> {
  if (typeof options.code !== "string" || Buffer.byteLength(options.code) > CODE_LIMITS.sourceBytes) throw new CodeModeError("SOURCE_LIMIT_EXCEEDED");
  const input = JSON.parse(encodeCodeJson(options.input ?? null, { bytes: CODE_LIMITS.inputBytes }));
  if (options.signal?.aborted) throw new CodeModeError("CANCELLED");
  const executionMs = Math.max(1, Math.min(options.executionMs ?? CODE_LIMITS.executionMs, CODE_LIMITS.executionMs));
  const wallMs = Math.max(1, Math.min(options.wallMs ?? CODE_LIMITS.wallMs, CODE_LIMITS.wallMs));
  const releaseWorker = codeCapacity.acquireWorker();
  let worker: Worker;
  try {
    worker = new Worker(new URL(import.meta.url.endsWith(".ts") ? "./sandbox-worker.ts" : "./sandbox-worker.js", import.meta.url), {
      workerData: { code: options.code, input, executionMs }, execArgv: [],
      resourceLimits: { maxOldGenerationSizeMb: CODE_LIMITS.workerMb, maxYoungGenerationSizeMb: 16, stackSizeMb: 2 },
      stdout: true, stderr: true,
    });
  } catch (error) { releaseWorker(); throw error; }
  // Do not forward runtime diagnostics containing untrusted script details.
  worker.stdout.resume(); worker.stderr.resume();
  return new Promise((resolve, reject) => {
    const controller = new AbortController();
    const issuedSchemas = new Map<number, { name: string; shape: CodeReadShape }>();
    let finished = false, reads = 0, readAttempts = 0, proposals = 0, intermediates = 0, lastId = 0;
    const fail = (code: string, phase?: string) => { void finish(undefined, new CodeModeError(code, code, phase)); };
    const abort = () => fail("CANCELLED");
    const timer = setTimeout(() => fail("SANDBOX_TIMEOUT"), wallMs);
    options.signal?.addEventListener("abort", abort, { once: true });
    async function finish(result?: CodeJson, error?: CodeModeError) {
      if (finished) return;
      finished = true; clearTimeout(timer); controller.abort();
      options.signal?.removeEventListener("abort", abort);
      worker.removeAllListeners("message");
      try { await worker.terminate(); } finally { releaseWorker(); }
      if (error) reject(error); else resolve({ result: result! });
    }
    worker.once("error", error => fail(error.code === "ERR_WORKER_OUT_OF_MEMORY" ? "SANDBOX_MEMORY_EXCEEDED" : "SANDBOX_EXECUTION_FAILED"));
    worker.once("exit", () => { if (!finished) fail("SANDBOX_EXECUTION_FAILED"); });
    worker.on("message", (message: WorkerReply) => {
      if (finished) return;
      try {
        encodeCodeJson(message, { bytes: CODE_LIMITS.argumentBytes });
        if (message.type === "result") {
          encodeCodeJson(message.result, { bytes: CODE_LIMITS.resultBytes });
          void finish(message.result); return;
        }
        if (message.type === "error") {
          const ref = message.error.schemaIssueRef;
          const issued = ref && issuedSchemas.get(ref.readId);
          const schemaIssue = message.error.code === "SANDBOX_SCHEMA_FIELD_ERROR" && issued ? codeSchemaIssue(issued.name, issued.shape, ref!.nodes) : undefined;
          void finish(undefined, new CodeModeError(message.error.code, message.error.code, message.error.phase,
            message.error.code === "INVALID_JSON" ? safeCodeJsonIssue(message.error.jsonIssue) : undefined, schemaIssue)); return;
        }
        if (message.type !== "call" || !["call", "propose"].includes(message.operation)
          || !Number.isSafeInteger(message.id) || message.id !== lastId + 1
          || typeof message.name !== "string" || message.name.length > 128 || !message.args || Array.isArray(message.args) || typeof message.args !== "object") throw new CodeModeError("INVALID_MESSAGE");
        lastId = message.id;
        const reading = message.operation === "call";
        if (reading && ++readAttempts > CODE_LIMITS.calls) throw new CodeModeError("CALL_BUDGET_EXCEEDED");
        if (!reading && ++proposals > CODE_LIMITS.steps) throw new CodeModeError("PLAN_LIMIT_EXCEEDED");
        if (hostCalls >= CODE_LIMITS.hostCalls || (reading && reads >= CODE_LIMITS.reads)) throw new CodeModeError("CAPACITY_EXCEEDED");
        hostCalls++; if (reading) reads++;
        const watchdog = setTimeout(() => fail("TOOL_TIMEOUT"), Math.min(CODE_LIMITS.toolMs, wallMs));
        void (async () => {
          try {
            const value = await options[message.operation](message.name, message.args as Record<string, unknown>, controller.signal);
            const encoded = encodeCodeJson(value, { bytes: CODE_LIMITS.toolResultBytes });
            const schema = reading ? options.readSchema?.(message.name) : undefined;
            const shape = schema ? codeReadShape(schema) : undefined;
            if (shape) issuedSchemas.set(message.id, { name: message.name, shape });
            const payload = { value: JSON.parse(encoded), ...(shape ? { shape } : {}) };
            // Metadata shares the original response/intermediate bounds.
            intermediates += Buffer.byteLength(encodeCodeJson(payload, { bytes: CODE_LIMITS.toolResultBytes }));
            if (intermediates > CODE_LIMITS.intermediateBytes) throw new CodeModeError("INTERMEDIATE_LIMIT_EXCEEDED");
            if (!finished) worker.postMessage({ type: "response", id: message.id, ...payload } satisfies HostReply);
          } catch (error) {
            if (error instanceof CodeModeError && ["INTERMEDIATE_LIMIT_EXCEEDED", "OUTPUT_LIMIT_EXCEEDED", "JSON_LIMIT_EXCEEDED", "INVALID_JSON"].includes(error.code)) { fail(error.code); return; }
            if (!finished) worker.postMessage({ type: "response", id: message.id,
              error: { code: error instanceof CodeModeError || error instanceof DomainError ? error.code : "HOST_CALL_FAILED", message: "业务调用失败" },
            } satisfies HostReply);
          } finally {
            clearTimeout(watchdog); hostCalls--; if (reading) reads--;
          }
        })();
      } catch (error) { fail(error instanceof CodeModeError ? error.code : "INVALID_MESSAGE"); }
    });
    if (options.signal?.aborted) abort();
  });
}

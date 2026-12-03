/** One capability handler path; transports supply current identity and scope checks. */
import { AjvJsonSchemaValidator } from "@modelcontextprotocol/sdk/validation/ajv";
import { AsyncLocalStorage } from "node:async_hooks";
import type { ToolCtx, ToolDef } from "./capabilities/tools.ts";
import { describeTool } from "./capabilities/contracts.ts";
import { DomainError } from "../../shared/errors.ts";
import type { CodeBudget } from "./code-mode/budget.ts";
import { codeCapacity } from "./code-mode/budget.ts";
import { currentCodeContext } from "./code-mode/context.ts";
import { encodeCodeJson } from "./code-mode/json.ts";
import { CODE_LIMITS } from "./code-mode/limits.ts";
import { CodeParameterError } from "./code-mode/parameter-error.ts";

export interface CapabilityMetric { toolName: string; success: boolean; durationMs: number; errorCode?: string }
export interface CapabilityAccess {
  authorize(tool: ToolDef, args: Record<string, unknown>): Promise<ToolCtx>;
  revalidate(tool: ToolDef, args: Record<string, unknown>, value: unknown): Promise<void>;
  observe?(metric: CapabilityMetric): void;
}
const validator = new AjvJsonSchemaValidator();
const inputs = new WeakMap<ToolDef, ReturnType<typeof validator.getValidator<Record<string, unknown>>>>();
const outputs = new WeakMap<ToolDef, ReturnType<typeof validator.getValidator<Record<string, unknown>>>>();
const capabilityAccess = new AsyncLocalStorage<CapabilityAccess>();
/** Aggregate reads retain the caller's trusted adapter for every child. */
export function invokeNestedCapability(tool: ToolDef, args: Record<string, unknown>) {
  const access = capabilityAccess.getStore();
  if (!access || tool.kind !== "read") throw new DomainError("FORBIDDEN", "聚合读取必须通过受信调用网关", null);
  return invokeCapability(access, tool, args);
}
/** Existing direct domain snapshots participate in the same attempt/capacity/fact accounting. */
export async function readCapabilitySnapshot<T>(toolName: string, parameters: Record<string, unknown>, read: () => Promise<T>, phase: "prepare" | "verify" = "verify", observe: (value: T) => unknown = value => value): Promise<T> {
  const context = currentCodeContext();
  if (!context) return read();
  context.budget.reserve();
  const release = codeCapacity.acquireHost(), end = context.begin();
  try {
    const value = await read();
    const json = JSON.parse(encodeCodeJson(observe(value), { domain: true, bytes: CODE_LIMITS.toolResultBytes }));
    context.record(toolName, parameters, json, undefined, phase);
    return value;
  } catch (error) { context.record(toolName, parameters, null, error, phase); throw error; }
  finally { release(); end(); }
}
export async function invokeCapability(access: CapabilityAccess, tool: ToolDef, args: Record<string, unknown>, budget?: CodeBudget): Promise<Record<string, unknown>> {
  const context = currentCodeContext();
  (budget ?? context?.budget)?.reserve();
  const release = codeCapacity.acquireHost();
  const settled = context?.begin();
  const started = performance.now();
  let success = false, errorCode: string | undefined;
  try {
    let input = inputs.get(tool);
    if (!input) { input = validator.getValidator<Record<string, unknown>>(tool.inputSchema); inputs.set(tool, input); }
    const parsed = input(args);
    if (!parsed.valid) throw context ? new CodeParameterError(tool.name, tool.inputSchema) : new DomainError("VALIDATION", "工具参数不合法", { tool: tool.name });
    const ctx = await access.authorize(tool, args);
    const raw = await capabilityAccess.run(access, () => tool.handler(ctx, parsed.data));
    // Preserve existing MCP conversion for domain Date values and result envelopes.
    const value = JSON.parse(context
      ? encodeCodeJson(raw, { domain: true, bytes: CODE_LIMITS.toolResultBytes })
      : JSON.stringify(raw)) as Record<string, unknown>;
    let output = outputs.get(tool);
    if (!output) { output = validator.getValidator<Record<string, unknown>>(describeTool(tool).outputSchema!); outputs.set(tool, output); }
    if (!output(value).valid) throw new DomainError("INTERNAL", "工具结果不符合输出契约", { tool: tool.name });
    await access.revalidate(tool, args, value);
    if (tool.kind === "read") context?.captureRead(tool.name, args, value);
    success = true;
    context?.record(tool.name, args, value, undefined, tool.kind === "read" ? "read" : "commit");
    return value;
  } catch (error) {
    context?.record(tool.name, args, null, error, tool.kind === "read" ? "read" : "commit");
    errorCode = error instanceof DomainError ? error.code : "INTERNAL";
    throw error;
  } finally {
    release();
    settled?.();
    try { access.observe?.({ toolName: tool.name, success, durationMs: Math.max(0, Math.round(performance.now() - started)), ...(errorCode ? { errorCode } : {}) }); } catch { /* Observation cannot change business results. */ }
  }
}

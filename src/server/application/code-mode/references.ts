import type { CodeJson, CodeReference } from "../../../shared/code-mode.ts";
import { CODE_LIMITS, CodeModeError } from "./limits.ts";
import { encodeCodeJson } from "./json.ts";
const forbidden = new Set(["__proto__", "constructor", "prototype"]);
const scopeKeys = new Set(["actor", "actorId", "token", "tokenId", "memberId", "ownerId", "projectId", "projectIds", "userConfirmed", "idempotencyKey"]);
export function substituteCodeReferences(value: unknown, replacement: (ref: unknown) => unknown): unknown {
  if (!value || typeof value !== "object") return value;
  if (Object.hasOwn(value, "$codeRef")) return replacement(value);
  if (Array.isArray(value)) return value.map(item => substituteCodeReferences(item, replacement));
  return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, substituteCodeReferences(item, replacement)]).filter(([, item]) => item !== undefined));
}
export function makeCodeRef(action: { stepId: string }, path: string[]): CodeReference {
  if (!action || typeof action.stepId !== "string" || !action.stepId.length || !Array.isArray(path) || !path.length || path.length > CODE_LIMITS.depth
    || path.some(key => typeof key !== "string" || !key.length || key.length > 128 || forbidden.has(key))) throw new CodeModeError("INVALID_REFERENCE");
  return { $codeRef: { stepId: action.stepId, path: [...path] } };
}
function reference(value: unknown): CodeReference["$codeRef"] | null {
  if (!value || typeof value !== "object" || Array.isArray(value) || !Object.hasOwn(value, "$codeRef")) return null;
  if (Object.keys(value).length !== 1) throw new CodeModeError("INVALID_REFERENCE");
  const ref = (value as CodeReference).$codeRef;
  if (!ref || typeof ref !== "object" || Object.keys(ref).sort().join(",") !== "path,stepId") throw new CodeModeError("INVALID_REFERENCE");
  return makeCodeRef({ stepId: ref.stepId }, ref.path).$codeRef;
}
export function codeSchemaAtPath(schema: Record<string, unknown>, path: string[]): Record<string, unknown> {
  const walk = (node: Record<string, unknown>, rest: string[], seen: Set<string>): Record<string, unknown> => {
    if (typeof node.$ref === "string") {
      const match = /^#\/\$defs\/([A-Za-z0-9_-]+)$/u.exec(node.$ref);
      const target = match && (schema.$defs as Record<string, Record<string, unknown>> | undefined)?.[match[1]!];
      if (!target || seen.has(node.$ref)) throw new CodeModeError("INVALID_REFERENCE");
      return walk(target, rest, new Set([...seen, node.$ref]));
    }
    const variants = node.anyOf ?? node.oneOf;
    if (Array.isArray(variants)) {
      const branches = (variants as Record<string, unknown>[]).filter(branch => branch.type !== "null");
      if (!branches.length) throw new CodeModeError("INVALID_REFERENCE");
      const results = branches.map(branch => walk(branch, rest, seen));
      if (results.some(result => encodeCodeJson(result) !== encodeCodeJson(results[0]))) throw new CodeModeError("INVALID_REFERENCE", "引用类型在输出分支间不一致");
      return results[0]!;
    }
    if (!rest.length) return node;
    const [key, ...tail] = rest as [string, ...string[]];
    if (forbidden.has(key)) throw new CodeModeError("INVALID_REFERENCE");
    const properties = node.properties as Record<string, Record<string, unknown>> | undefined;
    if (properties && Object.hasOwn(properties, key)) return walk(properties[key]!, tail, new Set());
    if (node.type === "array" && /^(0|[1-9]\d*)$/u.test(key) && node.items && !Array.isArray(node.items)) return walk(node.items as Record<string, unknown>, tail, new Set());
    throw new CodeModeError("INVALID_REFERENCE", "引用字段没有声明输出契约");
  };
  return walk(schema, path, new Set());
}
export function validateCodeReferences(template: unknown, previous: ReadonlyMap<string, { outputSchema: Record<string, unknown> }>) {
  encodeCodeJson(template);
  const found: { parameterPath: string[]; stepId: string; outputPath: string[]; outputSchema: Record<string, unknown> }[] = [];
  const visit = (value: unknown, path: string[]) => {
    const ref = reference(value);
    if (ref) {
      if (path.some(key => scopeKeys.has(key))) throw new CodeModeError("INVALID_REFERENCE", "身份与项目范围不能通过引用改变");
      const source = previous.get(ref.stepId);
      if (!source) throw new CodeModeError("INVALID_REFERENCE", "引用必须属于当前计划的前序步骤");
      found.push({ parameterPath: path, stepId: ref.stepId, outputPath: ref.path, outputSchema: codeSchemaAtPath(source.outputSchema, ref.path) });
      return;
    }
    if (Array.isArray(value)) value.forEach((item, index) => visit(item, [...path, String(index)]));
    else if (value && typeof value === "object") for (const [key, item] of Object.entries(value)) visit(item, [...path, key]);
  };
  visit(template, []);
  return found;
}
export function resolveCodeRefs(template: unknown, outputs: ReadonlyMap<string, { verified: boolean; value: unknown }>): CodeJson {
  encodeCodeJson(template);
  const visit = (value: unknown): CodeJson => {
    const ref = reference(value);
    if (ref) {
      const source = outputs.get(ref.stepId);
      if (!source?.verified) throw new CodeModeError("REFERENCE_UNAVAILABLE");
      let result = source.value;
      for (const key of ref.path) {
        if (!result || typeof result !== "object" || !Object.hasOwn(result, key)) throw new CodeModeError("REFERENCE_UNAVAILABLE");
        result = (result as Record<string, unknown>)[key];
      }
      return JSON.parse(encodeCodeJson(result));
    }
    if (Array.isArray(value)) return value.map(visit);
    if (value && typeof value === "object") return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, visit(item)]));
    return value as CodeJson;
  };
  const result = visit(template);
  encodeCodeJson(result);
  return result;
}

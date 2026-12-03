import { createHash } from "node:crypto";
import { CODE_LIMITS, CodeModeError } from "./limits.ts";

export function encodeCodeJson(value: unknown, limits: { bytes?: number; depth?: number; nodes?: number; domain?: boolean } = {}): string {
  const maxBytes = limits.bytes ?? CODE_LIMITS.argumentBytes;
  const maxDepth = Math.min(limits.depth ?? CODE_LIMITS.depth, CODE_LIMITS.depth);
  const maxNodes = Math.min(limits.nodes ?? CODE_LIMITS.nodes, CODE_LIMITS.nodes);
  let bytes = 0, nodes = 0;
  const parts: string[] = [], ancestors = new Set<object>();
  const append = (text: string) => {
    bytes += Buffer.byteLength(text);
    if (bytes > maxBytes) throw new CodeModeError("OUTPUT_LIMIT_EXCEEDED");
    parts.push(text);
  };
  const string = (text: string) => {
    if (Buffer.byteLength(text) > maxBytes - bytes) throw new CodeModeError("OUTPUT_LIMIT_EXCEEDED");
    append(JSON.stringify(text));
  };
  const visit = (item: unknown, depth: number) => {
    if (++nodes > maxNodes || depth > maxDepth) throw new CodeModeError("JSON_LIMIT_EXCEEDED");
    if (item === null) return append("null");
    if (typeof item === "string") return string(item);
    if (typeof item === "boolean") return append(String(item));
    if (typeof item === "number" && Number.isFinite(item)) return append(JSON.stringify(item));
    if (limits.domain && item instanceof Date) return string(item.toISOString());
    if (limits.domain && item === undefined) return append("null");
    if (typeof item !== "object") throw new CodeModeError("INVALID_JSON");
    if (ancestors.has(item) || Object.getOwnPropertySymbols(item).length) throw new CodeModeError("INVALID_JSON");
    if (!Array.isArray(item) && ![Object.prototype, null].includes(Object.getPrototypeOf(item))) throw new CodeModeError("INVALID_JSON");
    ancestors.add(item);
    if (Array.isArray(item)) {
      if (item.length > maxNodes - nodes) throw new CodeModeError("JSON_LIMIT_EXCEEDED");
      append("[");
      for (let i = 0; i < item.length; i++) {
        const descriptor = Object.getOwnPropertyDescriptor(item, String(i));
        if (!descriptor || !("value" in descriptor)) throw new CodeModeError("INVALID_JSON");
        if (i) append(","); visit(descriptor.value, depth + 1);
      }
      append("]");
    } else {
      const keys = Object.keys(item).filter(key => !limits.domain || Object.getOwnPropertyDescriptor(item, key)?.value !== undefined).sort();
      if (keys.length > maxNodes - nodes) throw new CodeModeError("JSON_LIMIT_EXCEEDED");
      append("{");
      keys.forEach((key, i) => {
        if (["__proto__", "constructor", "prototype"].includes(key)) throw new CodeModeError("INVALID_JSON");
        const descriptor = Object.getOwnPropertyDescriptor(item, key)!;
        if (!("value" in descriptor)) throw new CodeModeError("INVALID_JSON");
        if (i) append(","); string(key); append(":"); visit(descriptor.value, depth + 1);
      });
      append("}");
    }
    ancestors.delete(item);
  };
  visit(value, 0);
  return parts.join("");
}
export const hashCodeJson = (value: unknown) => createHash("sha256").update(encodeCodeJson(value)).digest("hex");

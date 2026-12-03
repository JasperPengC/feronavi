import { AjvJsonSchemaValidator } from "@modelcontextprotocol/sdk/validation/ajv";
import type { ToolDef } from "../application/capabilities/tools.ts";
import { assistantResourceReadName, type AssistantContinuation } from "./assistant-continuation.ts";
import { hashCodeJson } from "../application/code-mode/json.ts";
import { CODE_LIMITS, CodeModeError } from "../application/code-mode/limits.ts";

/** Only explicit current references to verified receipts can schedule deterministic detail reads. */
export function assistantReceiptReadbacks(question: string, state: AssistantContinuation | undefined, tools: readonly ToolDef[]) {
  const clauses = question.split(/[。！？\n.!?]/u);
  const readback = /回读|(?:读取|查询).{0,80}详情|(?:逐一|分别).{0,16}(?:读取|查询)|\b(?:re-?read|read\s+back|verify)\b/iu;
  const negative = /(?:不要|无需|不必|别|不再|do\s+not|don't|without)\s*.{0,8}(?:读取|查询|回读|read|verify)/iu;
  if (!clauses.some(clause => readback.test(clause) && !negative.test(clause))) return [];
  const references = new Set(Array.from(question.matchAll(/(?<![a-z0-9])[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}(?![a-z0-9])/giu), match => match[0].toLowerCase()));
  for (const clause of clauses.filter(clause => negative.test(clause))) {
    for (const id of references) if (clause.toLowerCase().includes(id)) references.delete(id);
  }
  const reads: { toolName: string; parameters: Record<string, unknown> }[] = [], seen = new Set<string>();
  const validator = new AjvJsonSchemaValidator();
  for (const action of state?.actions ?? []) {
    if (!["confirmed", "succeeded"].includes(action.status) || !action.result || action.result.outcome === "approval_pending") continue;
    for (const resource of action.result.resources) {
      if (!references.has(resource.id.toLowerCase())) continue;
      const tool = tools.find(tool => tool.kind === "read" && tool.name === assistantResourceReadName(resource.kind));
      const key = resource.kind + "Id";
      if (!tool || !Object.hasOwn(tool.inputSchema.properties ?? {}, key)) continue;
      const parameters: Record<string, unknown> = { [key]: resource.id };
      if (Array.isArray(tool.inputSchema.required) && tool.inputSchema.required.includes("projectId") && action.projectId) parameters.projectId = action.projectId;
      if (!validator.getValidator(tool.inputSchema)(parameters).valid) continue;
      const hash = hashCodeJson({ name: tool.name, parameters });
      if (seen.has(hash)) continue;
      seen.add(hash); reads.push({ toolName: tool.name, parameters });
      if (reads.length > CODE_LIMITS.calls) throw new CodeModeError("CALL_BUDGET_EXCEEDED");
    }
  }
  return reads;
}

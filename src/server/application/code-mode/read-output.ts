import type { ToolDef } from "../capabilities/tools.ts";
import { describeTool } from "../capabilities/contracts.ts";
import { outputSchemaFor } from "../tool-contracts.ts";

/** Code receives the verified business value, with binary content kept in host downloads. */
export function codeReadOutputSchema(tool: ToolDef): Record<string, unknown> {
  const schema = readOutputSchema(tool);
  if (!schema.$defs || typeof schema.$defs !== "object") return schema;
  // Only prune the generated root-definition subset. URI scopes, anchors,
  // dynamic references and escaped pointers require full schema resolution.
  const simple = (value: unknown, root = false): boolean => {
    if (!value || typeof value !== "object") return true;
    if (Array.isArray(value)) return value.every(child => simple(child));
    const node = value as Record<string, unknown>;
    if (["$id", "$anchor", "$dynamicAnchor", "$dynamicRef", "$recursiveAnchor", "$recursiveRef"].some(key => key in node)) return false;
    if (!root && "$defs" in node) return false;
    if (typeof node.$ref === "string" && !/^#\/\$defs\/[^/~]+$/.test(node.$ref)) return false;
    return Object.values(node).every(child => simple(child));
  };
  if (!simple(schema, true)) return schema;
  const definitions = schema.$defs as Record<string, unknown>;
  const needed = new Set<string>();
  let externalRefs = false;
  const visit = (value: unknown): void => {
    if (!value || typeof value !== "object") return;
    if (Array.isArray(value)) { value.forEach(visit); return; }
    const node = value as Record<string, unknown>;
    if (typeof node.$ref === "string") {
      if (node.$ref.startsWith("#/$defs/")) {
        const key = node.$ref.slice(8).split("/")[0]!;
        if (!needed.has(key)) { needed.add(key); visit(definitions[key]); }
      } else externalRefs = true;
    }
    for (const [key, child] of Object.entries(node)) if (key !== "$defs") visit(child);
  };
  visit(schema);
  if (externalRefs) return schema;
  const { $defs: _definitions, ...root } = schema;
  return { ...root, ...(needed.size ? { $defs: Object.fromEntries([...needed].map(key => [key, definitions[key]])) } : {}) };
}

function readOutputSchema(tool: ToolDef): Record<string, unknown> {
  if (["attachment.download", "project.report"].includes(tool.name)) return {
    type: "object", properties: {
      filename: { type: "string" }, mimeType: { type: "string" }, sizeBytes: { type: "integer" },
      downloadUrl: { type: "string" }, ...(tool.name === "project.report" ? { note: { type: "string" } } : {}),
    }, required: ["filename", "mimeType", "sizeBytes", "downloadUrl"], additionalProperties: false,
  };
  if (tool.outputSchema && !tool.resultEnvelope) return describeTool(tool).outputSchema!;
  const schema = tool.outputSchema ?? outputSchemaFor(tool);
  const result = structuredClone((schema.properties as Record<string, Record<string, unknown>>).result!);
  const definitions = schema.$defs as Record<string, Record<string, unknown>> | undefined;
  const refs: string[] = [];
  const collect = (value: unknown): void => {
    if (!value || typeof value !== "object") return;
    if (Array.isArray(value)) { value.forEach(collect); return; }
    const node = value as Record<string, unknown>;
    if (typeof node.$ref === "string") refs.push(node.$ref);
    Object.values(node).forEach(collect);
  };
  collect(result); collect(definitions);
  if (definitions && refs.every(ref => ref.startsWith("#/$defs/") && Object.hasOwn(definitions, ref.slice(8)))) {
    // Generated business contracts only refer to root definitions. Keep those
    // pointers at the root and expose the actual object fields to the model.
    let body = result;
    const visited = new Set<string>();
    while (typeof body.$ref === "string" && !visited.has(body.$ref)) {
      visited.add(body.$ref);
      const { $ref, ...siblings } = body;
      body = { ...structuredClone(definitions[$ref.slice(8)]!), ...siblings };
    }
    return { ...body, $defs: structuredClone(definitions) };
  }
  // Keep the original root for JSON pointers outside result; pointers within
  // result follow its new location. Never mutate the ordinary MCP contract.
  const rootName = "__codeEnvelope";
  const relocate = (value: unknown): unknown => {
    if (Array.isArray(value)) return value.map(relocate);
    if (!value || typeof value !== "object") return value;
    return Object.fromEntries(Object.entries(value).map(([key, item]) => {
      if (key === "$ref" && typeof item === "string" && item.startsWith("#")) {
        const prefix = "#/properties/result";
        return [key, item === prefix || item.startsWith(`${prefix}/`) ? `#${item.slice(prefix.length)}` : `#/$defs/${rootName}${item.slice(1)}`];
      }
      return [key, relocate(item)];
    }));
  };
  // Only reference-bearing schemas need the retained envelope.
  if (!JSON.stringify(result).includes('"$ref"')) return result;
  const relocated = relocate(result) as Record<string, unknown>;
  const retained = structuredClone(schema);
  const relocateRoot = (value: unknown): unknown => {
    if (Array.isArray(value)) return value.map(relocateRoot);
    if (!value || typeof value !== "object") return value;
    return Object.fromEntries(Object.entries(value).map(([key, item]) => [key,
      key === "$ref" && typeof item === "string" && item.startsWith("#") ? `#/$defs/${rootName}${item.slice(1)}` : relocateRoot(item)]));
  };
  return { ...relocated, $defs: { ...(relocated.$defs as Record<string, unknown> | undefined), [rootName]: relocateRoot(retained) } };
}

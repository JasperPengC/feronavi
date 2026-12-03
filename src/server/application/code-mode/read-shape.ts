/** Compact, host-owned field information. It improves calculation diagnostics;
 * the guarded capability gateway remains the authorization boundary. */
export interface CodeReadShapeNode {
  types?: string[];
  fields?: Record<string, number>;
  extra?: boolean | number;
  item?: number;
  ref?: number;
  branches?: number[];
}
export interface CodeReadShape { root: number; nodes: CodeReadShapeNode[] }

export function codeReadShape(schema: Record<string, unknown>): CodeReadShape | undefined {
  // URI-scoped/dynamic schemas continue to use their existing full validator.
  // Do not guess how their references or pattern-defined fields resolve.
  const supported = (value: unknown): boolean => {
    if (!value || typeof value !== "object") return true;
    if (Array.isArray(value)) return value.every(supported);
    const object = value as Record<string, unknown>;
    if (["$id", "$anchor", "$dynamicAnchor", "$dynamicRef", "$recursiveRef", "patternProperties", "unevaluatedProperties", "if", "then", "else"].some(key => key in object)) return false;
    if (typeof object.$ref === "string" && !object.$ref.startsWith("#/")) return false;
    return Object.values(object).every(supported);
  };
  if (!supported(schema)) return undefined;
  const nodes: CodeReadShapeNode[] = [], seen = new Map<unknown, number>();
  const resolve = (ref: string) => {
    let value: unknown = schema;
    for (const part of ref.slice(2).split("/")) {
      const key = part.replaceAll("~1", "/").replaceAll("~0", "~");
      if (!value || typeof value !== "object" || !Object.hasOwn(value, key)) return true;
      value = (value as Record<string, unknown>)[key];
    }
    return value;
  };
  const compile = (value: unknown): number => {
    const prior = seen.get(value);
    if (prior !== undefined) return prior;
    const id = nodes.length, node: CodeReadShapeNode = {};
    nodes.push(node); seen.set(value, id);
    if (!value || typeof value !== "object" || Array.isArray(value)) { node.extra = true; return id; }
    const object = value as Record<string, unknown>;
    if (typeof object.type === "string") node.types = [object.type];
    else if (Array.isArray(object.type)) node.types = object.type.filter((type): type is string => typeof type === "string");
    if (typeof object.$ref === "string") node.ref = compile(resolve(object.$ref));
    const fields = object.properties;
    if (fields && typeof fields === "object" && !Array.isArray(fields))
      node.fields = Object.fromEntries(Object.entries(fields).map(([key, child]) => [key, compile(child)]));
    if (object.items && !Array.isArray(object.items)) node.item = compile(object.items);
    if (fields || node.types?.includes("object") || Object.hasOwn(object, "additionalProperties"))
      node.extra = typeof object.additionalProperties === "object" && object.additionalProperties !== null
        ? compile(object.additionalProperties) : object.additionalProperties !== false;
    const branches = [object.allOf, object.anyOf, object.oneOf].flatMap(value => Array.isArray(value) ? value : []);
    if (branches.length) node.branches = branches.map(compile);
    if (!node.types && !node.fields && node.ref === undefined && !node.branches && node.extra === undefined) node.extra = true;
    return id;
  };
  const root = compile(schema);
  return { root, nodes };
}

/** Resolve ordinal guest references using only the host's issued contract. */
export function codeSchemaIssue(toolName: string, shape: CodeReadShape, ids: number[]): import("../../../shared/code-mode.ts").CodeSchemaIssue | undefined {
  if (!ids.length || ids.length > 32 || ids.some(id => !Number.isSafeInteger(id) || !shape.nodes[id])) return;
  const wanted = new Set(ids), seen = new Set<number>();
  const locations: import("../../../shared/code-mode.ts").CodeSchemaIssue["locations"] = [];
  const fieldsAt = (id: number, seen = new Set<number>()): string[] => {
    if (seen.has(id)) return [];
    seen.add(id);
    const node = shape.nodes[id]!;
    return [...new Set([...Object.keys(node.fields ?? {}), ...(node.ref === undefined ? [] : fieldsAt(node.ref, seen)), ...(node.branches ?? []).flatMap(branch => fieldsAt(branch, seen))])];
  };
  const visit = (id: number, path: string[]) => {
    if (seen.has(id) || path.length > 32 || locations.length >= 8) return;
    seen.add(id);
    const node = shape.nodes[id]!;
    if (wanted.has(id)) {
      const fields = fieldsAt(id);
      locations.push({ path, fields: fields.slice(0, 32), complete: fields.length <= 32 });
    }
    if (node.ref !== undefined) visit(node.ref, path);
    for (const branch of node.branches ?? []) visit(branch, path);
    for (const [key, child] of Object.entries(node.fields ?? {})) visit(child, [...path, key]);
    if (node.item !== undefined) visit(node.item, [...path, "*"]);
    if (typeof node.extra === "number") visit(node.extra, [...path, "*"]);
  };
  visit(shape.root, []);
  if (!locations.length) return;
  const issue = { toolName, locations };
  // Very large property names fall back to the existing complete schema lookup.
  if (Buffer.byteLength(JSON.stringify(issue)) > 8192) return;
  return issue;
}

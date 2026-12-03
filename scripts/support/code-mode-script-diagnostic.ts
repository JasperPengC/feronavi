import ts from "typescript";

const fields = new Set(["input", "length", "filter", "map", "flatMap", "some", "every", "reduce", "includes", "all", "call", "propose", "ref", "then", "id", "targetId", "projectId", "workItemId", "requirementId", "revisionId", "caseId", "caseIds", "baseRevision", "revision", "requirements", "impacts", "kind", "affectedTasks", "coveredCases", "workItem", "parent", "parentId", "children", "created", "linked"]);
const publicKinds = new Set(["WORK_ITEM", "MILESTONE", "ITERATION", "RELEASE", "TEST_CASE"]);
/** Safe, bounded calculation metadata; never preserves source or arbitrary values. */
export function benchmarkCalculationShape(code: string): unknown {
  const source = ts.createSourceFile("guest.js", code, ts.ScriptTarget.Latest, true, ts.ScriptKind.JS);
  const symbols = new Map<string, string>();
  let nodes = 0;
  const shape = (node: ts.Node, depth = 0): unknown => {
    if (++nodes > 512 || depth > 16) return "limited";
    const child = (value: ts.Node) => shape(value, depth + 1);
    const children = (values: readonly ts.Node[]) => {
      const result: unknown[] = [];
      for (const value of values) {
        if (nodes >= 512) break;
        result.push(child(value));
      }
      return result;
    };
    if (ts.isIdentifier(node)) {
      if (!symbols.has(node.text)) symbols.set(node.text, `symbol${symbols.size}`);
      return symbols.get(node.text);
    }
    if (ts.isStringLiteralLike(node) && publicKinds.has(node.text)) return { enum: node.text };
    if (ts.isStringLiteralLike(node) || ts.isNumericLiteral(node)) return ts.isNumericLiteral(node) ? "number" : "string";
    if (ts.isPropertyAccessExpression(node)) return { field: fields.has(node.name.text) ? node.name.text : "property", of: child(node.expression) };
    if (ts.isPropertyAssignment(node)) return { field: ts.isIdentifier(node.name) && fields.has(node.name.text) ? node.name.text : "property", value: child(node.initializer) };
    if (ts.isVariableDeclaration(node)) return { binding: child(node.name), value: node.initializer ? child(node.initializer) : null };
    if (ts.isBinaryExpression(node)) return { operator: ts.SyntaxKind[node.operatorToken.kind], left: child(node.left), right: child(node.right) };
    if (ts.isCallExpression(node)) return { call: child(node.expression), arguments: children(node.arguments) };
    if (ts.isArrowFunction(node) || ts.isFunctionExpression(node)) return { async: node.modifiers?.some(modifier => modifier.kind === ts.SyntaxKind.AsyncKeyword) ?? false, parameters: children(node.parameters.map(parameter => parameter.name)), body: child(node.body) };
    const semantic: ts.Node[] = [];
    ts.forEachChild(node, value => { if (semantic.length < 512) semantic.push(value); });
    return { kind: ts.SyntaxKind[node.kind], children: children(semantic) };
  };
  return shape(source);
}
export function benchmarkScalarResult(value: unknown, keys: readonly string[]): Record<string, number | boolean> {
  if (!value || typeof value !== "object" || Array.isArray(value)) return {};
  const object = value as Record<string, unknown>;
  return Object.fromEntries(keys.slice(0, 16).flatMap(key => {
    const scalar = object[key];
    return typeof scalar === "boolean" || typeof scalar === "number" && Number.isFinite(scalar) ? [[key, scalar]] : [];
  }));
}

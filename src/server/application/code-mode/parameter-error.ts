import { DomainError } from "../../../shared/errors.ts";
import type { CodeParameterIssue } from "../../../shared/code-mode.ts";

/** Only trusted gateway validation creates this diagnostic; supplied args stay private. */
export class CodeParameterError extends DomainError {
  readonly parameterIssue: CodeParameterIssue;
  constructor(toolName: string, schema: Record<string, unknown>) {
    super("VALIDATION", "工具参数不符合输入契约", { tool: toolName });
    const properties = schema.properties && typeof schema.properties === "object" && !Array.isArray(schema.properties)
      ? Object.keys(schema.properties) : [];
    const required = Array.isArray(schema.required) ? schema.required.filter((key): key is string => typeof key === "string") : [];
    const fields = properties.filter(key => key.length <= 128).slice(0, 32);
    const requiredFields = required.filter(key => fields.includes(key)).slice(0, 32);
    const composed = ["$ref", "$dynamicRef", "$recursiveRef", "allOf", "anyOf", "oneOf", "if", "patternProperties", "dependencies", "dependentSchemas"].some(key => Object.hasOwn(schema, key));
    this.parameterIssue = { toolName, fields, required: requiredFields,
      complete: !composed && fields.length === properties.length && requiredFields.length === required.length };
  }
}

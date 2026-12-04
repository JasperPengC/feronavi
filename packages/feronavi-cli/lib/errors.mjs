export class CliError extends Error {
  constructor(code, message, exitCode = 2, requestId) {
    super(message);
    this.code = code;
    this.exitCode = exitCode;
    this.requestId = requestId;
  }
}
export const argumentError = () =>
  new CliError("ARGUMENT_ERROR", "参数不合法，请使用 --help 查看用法");
export const configError = () =>
  new CliError("CONFIG_ERROR", "配置不合法或缺少地址、令牌");
const codes = new Set([
  "VALIDATION",
  "VERSION_CONFLICT",
  "CONFLICT",
  "FORBIDDEN",
  "UNAUTHORIZED",
  "NOT_FOUND",
  "TOKEN_EXPIRED",
  "POLICY_CHANGED",
  "PLAN_EXPIRED",
  "PLAN_STATE_CHANGED",
  "STEP_STATE_CHANGED",
  "STEP_NOT_STARTABLE",
  "GENERATION_CHANGED",
  "CONFIRMATION_REQUIRED",
  "CONTRACT_REQUIRED",
  "RATE_LIMITED",
  "CAPACITY_EXCEEDED",
  "OUTPUT_LIMIT_EXCEEDED",
  "CALL_BUDGET_EXCEEDED",
  "CANCELLED",
  "INTERNAL",
  "TIMEOUT",
  "GENERATION_UNAVAILABLE",
  "BLOCKED_BY_PREREQUISITE",
  "INPUT_REQUIRED",
  "SCHEMA_VALIDATION",
  "JSON_INVALID",
  "READ_LIMIT_EXCEEDED",
  "SOURCE_LIMIT_EXCEEDED",
  "HOST_OPERATION_PENDING",
  "INTERMEDIATE_LIMIT_EXCEEDED",
  "INVALID_BUDGET",
  "INVALID_JSON",
  "INVALID_MESSAGE",
  "INVALID_REFERENCE",
  "JSON_LIMIT_EXCEEDED",
  "PLAN_LIMIT_EXCEEDED",
  "REFERENCE_UNAVAILABLE",
  "VERIFICATION_FAILED",
  "SANDBOX_MISSING_RETURN",
  "SANDBOX_SYNTAX_ERROR",
  "SANDBOX_SCHEMA_FIELD_ERROR",
  "SANDBOX_TYPE_ERROR",
  "SANDBOX_REFERENCE_ERROR",
  "SANDBOX_ERROR",
  "SANDBOX_TIMEOUT",
  "SANDBOX_MEMORY_LIMIT",
  "SANDBOX_EXECUTION_FAILED",
  "SANDBOX_MEMORY_EXCEEDED",
]);
export function isServiceCode(value) {
  return codes.has(value);
}
export function serviceError(value, requestId) {
  const code = codes.has(value?.code) ? value.code : "SERVICE_ERROR";
  const exitCode = ["FORBIDDEN", "UNAUTHORIZED", "TOKEN_EXPIRED"].includes(code)
    ? 3
    : code === "CANCELLED"
      ? 130
      : ["INTERNAL", "TIMEOUT", "GENERATION_UNAVAILABLE"].includes(code)
        ? 4
        : 1;
  return new CliError(
    code,
    `服务端请求未完成（${code}），请检查权限、参数或请求状态`,
    exitCode,
    requestId,
  );
}

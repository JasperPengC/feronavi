import { z } from "zod";
export const codeSearchSchema = z.object({
  query: z.string().max(500).describe("首次搜索传原业务问题或领域与操作词；省略query和names只返回有限领域导航，不会返回业务契约").optional(),
  names: z.array(z.string().min(1).max(128)).max(3).describe("从搜索候选选择完整能力名称以取得精确契约，每次最多3个；省略responseBytes，不能猜名称").optional(),
  limit: z.number().int().min(1).max(10).describe("可选候选数上限，通常省略；不控制业务列表条数，也不能代替query").optional(),
  responseBytes: z.number().int().min(1024).max(128 * 1024).describe("可选搜索响应字节上限，通常省略；过小会使完整契约无法返回，不能截断Schema").optional(),
}).strict();
const requestKey = z.string().min(1).max(128);
export const CODE_SOURCE_DESCRIPTION = "直接写JavaScript函数体（最多32KiB UTF-8），宿主已提供async包装；不能再包function或箭头函数。顶层显式return JSON。脚本读取input字段时，必须在本次工具调用的同级input参数传入对应值，不能只传code。";
export const CODE_INPUT_DESCRIPTION = "本次脚本的显式JSON输入，与code同级传入；省略时input为null，不会从用户问题、上次调用或宿主环境自动填充。使用input.projectId等字段时在此传入原始项目和对象ID，不能猜ID或修改脚本伪造缺失事实。无输入的纯计算可以省略。";
export const codeExecuteSchema = z.object({ requestId: requestKey, code: z.string().describe(CODE_SOURCE_DESCRIPTION), input: z.json().describe(CODE_INPUT_DESCRIPTION).optional(), responseBytes: z.number().int().min(1024).max(96 * 1024).optional() }).strict();
export const codeCommitSchema = z.object({ requestId: requestKey, planId: z.string().uuid(), hash: z.string().regex(/^[a-f0-9]{64}$/u), version: z.number().int().positive(), userConfirmed: z.literal(true) }).strict();
export type CodeJson = null | boolean | number | string | CodeJson[] | { [key: string]: CodeJson };
export type CodeToolMode = "tools" | "code";
export interface CodeExecuteInput { requestId: string; code: string; input?: CodeJson; responseBytes?: number }
export interface CodeSearchInput { query?: string; names?: string[]; limit?: number; responseBytes?: number }
export interface CodeCommitInput { requestId: string; planId: string; hash: string; version: number; userConfirmed: true }
export interface CodeReference { $codeRef: { stepId: string; path: string[] } }
export type CodePlanStatus = "prepared" | "committing" | "succeeded" | "partially_succeeded" | "blocked" | "failed" | "unknown" | "cancelled" | "expired" | "superseded";
export type CodeStepStatus = "pending" | "running" | "succeeded" | "failed" | "unknown" | "cancelled" | "approval_pending";
export type CodeVerificationStatus = "verified" | "unverified" | "failed";
export interface CodeJsonIssue { reason: "undefined" | "non_finite" | "function" | "symbol" | "bigint" | "non_plain_object" | "cycle" | "accessor" | "sparse_array" | "unsafe_key"; path: number[] }
export interface CodeSchemaIssue { toolName: string; locations: { path: string[]; fields: string[]; complete: boolean }[] }
export interface CodeParameterIssue { toolName: string; fields: string[]; required: string[]; complete: boolean }
export interface CodeSafeError { code: string; message: string; phase?: string; recordId?: string; jsonIssue?: CodeJsonIssue; schemaIssue?: CodeSchemaIssue; parameterIssue?: CodeParameterIssue }
export const CODE_MODE_VERSION = 1;
export interface CodePreparedStep {
  stepId: string; toolName: string; parameters: { [key: string]: CodeJson };
  policyVersion: string; preparation: CodeJson; title: string;
}
export interface CodePlanDocument {
  formatVersion: 1; id: string; version: number; generation: string;
  memberId: string; origin: "token" | "assistant"; credentialScope: string;
  projectIds: string[]; expiresAt: string; sourceHash: string; steps: CodePreparedStep[];
}
export interface CodeFact {
  toolName: string; phase: "read" | "prepare" | "commit" | "verify";
  observedAt: string; parametersHash: string; complete: boolean;
  bytes?: number; pagination?: CodeJson; error?: CodeSafeError;
}
export interface CodePlanReference {
  planId: string; version: number; hash: string; expiresAt: string; uri: string;
  preview: { stepId: string; title: string; toolName: string }[];
}
export interface CodeReadRecovery { complete: boolean; reads: { toolName: string; parameters: Record<string, CodeJson>; observedAt: string; value: CodeJson }[] }
export interface CodeReply {
  version: 1; result: CodeJson; facts: CodeFact[]; recovery?: CodeReadRecovery;
  execution: { executionId: string; requestId: string; status: string; calls: number; incomplete: boolean };
  plan: CodePlanReference | null;
}
export interface CodePlanState {
  version: 1; document: CodePlanDocument | null; hash: string; status: CodePlanStatus;
  steps: { stepId: string; status: CodeStepStatus; verification: CodeVerificationStatus; result: CodeJson | null; error: CodeSafeError | null; startedAt: string | null; endedAt: string | null }[];
}

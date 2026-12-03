import type { CodeJson, CodePreparedStep, CodePlanState, CodeReadRecovery } from "../../../shared/code-mode.ts";
import type { RagResourceRef } from "../../../shared/rag.ts";
import type { AssistantAccess } from "../../services/assistant-tool-authorization.ts";
import type { CodePrincipal } from "../../repos/code-mode.repo.ts";
import type { CodeCatalogueAccess } from "./catalogue.ts";
import type { CodeExecutionContext } from "./context.ts";

/** Server-only provenance; never placed in model replies or executable source. */
export interface CodeRecordPolicy {
  version: 1;
  actorPolicyHash: string;
  reads: { toolName: string; parameters: Record<string, CodeJson>; resources: RagResourceRef[] }[];
}
export interface CodeRecordContent { recoverReads?: boolean; policy: CodeRecordPolicy | null; plan?: Pick<CodePlanState, "document" | "steps"> }
export interface CodeAccess extends CodeCatalogueAccess {
  principal: CodePrincipal;
  assistant: AssistantAccess;
  check(): Promise<void>;
  read(name: string, parameters: Record<string, unknown>): Promise<CodeJson>;
  actorPolicyHash(): Promise<string>;
  revalidateRecord(projectIds: string[], toolNames: string[], content?: CodeRecordContent): Promise<void | CodeReadRecovery>;
}
export interface CodeStepExecutor {
  prepare(access: CodeAccess, name: string, parameters: Record<string, unknown>, previous: readonly CodePreparedStep[]): Promise<CodePreparedStep>;
  commitCost(step: CodePreparedStep): number;
  execute(access: CodeAccess, step: CodePreparedStep, outputs: ReadonlyMap<string, { verified: boolean; value: unknown }>, context: CodeExecutionContext): Promise<{ output: CodeJson; receipt: CodeJson; approvalPending: boolean }>;
}

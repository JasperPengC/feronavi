import { AsyncLocalStorage } from "node:async_hooks";
import { DomainError } from "../../shared/errors.ts";
const approval = new AsyncLocalStorage<boolean>();
export const withEmbeddingApproval = <T>(run: () => Promise<T>) =>
  approval.run(true, run);
export function requireEmbeddingApproval() {
  if (!approval.getStore())
    throw new DomainError(
      "CONFLICT",
      "更换生效向量模型需要先预览影响范围并二次确认",
      { embeddingChangeRequired: true },
    );
}

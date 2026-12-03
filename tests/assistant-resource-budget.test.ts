// @vitest-environment node
import { expect, it, vi } from "vitest";
const state = vi.hoisted(() => ({ read: vi.fn(async () => ({ id: "item", projectId: "project" })) }));
vi.mock("../src/server/services/work-item.service.ts", () => ({ getWorkItem: state.read }));
vi.mock("../src/db/index.ts", () => ({ db: {}, sql: {} }));
import { readAssistantResource } from "../src/server/services/assistant-resource.ts";
import { CodeExecutionContext, withCodeContext } from "../src/server/application/code-mode/context.ts";
import { CodeBudget } from "../src/server/application/code-mode/budget.ts";
import type { Actor } from "../src/server/permission/actor.ts";
it("权限、历史和确认的资源快照统一计入共享预算，拒绝发生在实际读取之前", async () => {
  state.read.mockClear();
  const context = new CodeExecutionContext(new CodeBudget(1));
  const actor = { memberId: "member" } as Actor;
  await withCodeContext(context, () => readAssistantResource(actor, { kind: "workItem", id: "item" }));
  expect(context.budget.used).toBe(1);
  expect(context.facts[0]).toMatchObject({ toolName: "workitem.get", phase: "verify", complete: true });
  await expect(withCodeContext(context, () => readAssistantResource(actor, { kind: "workItem", id: "item" }))).rejects.toMatchObject({ code: "CALL_BUDGET_EXCEEDED" });
  expect(state.read).toHaveBeenCalledTimes(1);
});

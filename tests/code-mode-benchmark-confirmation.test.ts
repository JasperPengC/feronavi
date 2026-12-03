// @vitest-environment node
import { expect, it, vi } from "vitest";
import { readBenchmarkCommittedPlan } from "../scripts/support/code-mode-benchmark.ts";
import type { CodePlanReference, CodePlanState } from "../src/shared/code-mode.ts";

function fixture() {
  const plan: CodePlanReference = { planId: "plan", version: 1, hash: "hash", expiresAt: "2050-01-01", uri: "feronavi://code/plans/plan", preview: [] };
  const state: CodePlanState = { version: 1, hash: "hash", status: "succeeded", document: {
    formatVersion: 1, id: "plan", version: 1, generation: "generation", memberId: "member", origin: "token", credentialScope: "scope",
    projectIds: ["project"], expiresAt: "2050-01-01", sourceHash: "source", steps: [
      { stepId: "step", toolName: "fixture.create", parameters: {}, policyVersion: "policy", preparation: { hostOnly: true }, title: "create" },
    ],
  }, steps: [{ stepId: "step", status: "succeeded", verification: "verified", result: {
    output: { id: "new-business-object", projectId: "project" }, receipt: { hostOnly: true },
  }, error: null, startedAt: null, endedAt: null }] };
  return { plan, state };
}

it("提交后由宿主实际读取已验证输出，保留真实对象ID，不转发准备参数和内部回执", async () => {
  const { plan, state } = fixture();
  const before = structuredClone(state);
  const read = vi.fn(async () => state);
  const result = await readBenchmarkCommittedPlan({ plan, read });
  expect(read).toHaveBeenCalledTimes(1);
  expect(result).toEqual({ planId: "plan", version: 1, hash: "hash", steps: [{ stepId: "step", output: { id: "new-business-object", projectId: "project" } }] });
  expect(JSON.stringify(result)).not.toContain("hostOnly");
  expect(state).toEqual(before);
});

it.each(["prepared", "hash", "version", "step", "missing-document"])("提交后计划身份不一致时拒绝输出：%s", async issue => {
  const { plan, state } = fixture();
  if (issue === "prepared") state.status = "prepared";
  if (issue === "hash") state.hash = "different";
  if (issue === "version") state.document!.version++;
  if (issue === "step") state.steps[0].stepId = "different";
  if (issue === "missing-document") state.document = null;
  await expect(readBenchmarkCommittedPlan({ plan, read: async () => state })).rejects.toHaveProperty("code", "BENCHMARK_PLAN_STATE_MISMATCH");
});

it.each(["unverified", "missing", "summary", "failed"])("不能用未验证步骤、空结果或摘要猜业务对象：%s", async issue => {
  const { plan, state } = fixture();
  if (issue === "unverified") state.steps[0].verification = "unverified";
  if (issue === "missing") state.steps[0].result = null;
  if (issue === "summary") state.steps[0].result = { succeeded: 1 };
  if (issue === "failed") state.steps[0].status = "failed";
  await expect(readBenchmarkCommittedPlan({ plan, read: async () => state })).rejects.toHaveProperty("code", "BENCHMARK_PLAN_OUTPUT_UNAVAILABLE");
});

it("提交后读取被撤权时直接保留拒绝，不重试读取或伪造旧对象输出", async () => {
  const { plan } = fixture();
  const denied = Object.assign(new Error("读取已被拒绝"), { code: "FORBIDDEN" });
  const read = vi.fn(async (): Promise<CodePlanState> => { throw denied; });
  await expect(readBenchmarkCommittedPlan({ plan, read })).rejects.toBe(denied);
  expect(read).toHaveBeenCalledTimes(1);
});

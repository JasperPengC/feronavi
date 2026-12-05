import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import type { Actor } from "../../src/server/permission/actor.ts";
import { db } from "../../src/db/index.ts";
import { deliveryEvidence, deliveryReceipt } from "../../src/db/schema.ts";
import { createIntegration } from "../../src/server/services/integration.service.ts";
import { configureDeliverySource } from "../../src/server/services/delivery-source.service.ts";
import { createTestCase } from "../../src/server/services/test-case.service.ts";
import {
  createTestPlan,
  transitionTestPlan,
  startTestRun,
  recordTestRun,
  completeTestRun,
} from "../../src/server/services/test-run.service.ts";

/** 仅准备随机测试库的发布前置条件；候选和版本生命周期仍由真实 Agent 操作。 */
export async function prepareAgentRelease(
  actor: Actor,
  projectId: string,
  marker: string,
) {
  const database = new URL(
    process.env.DATABASE_URL ?? "postgres://invalid/",
  ).pathname.slice(1);
  assert.match(database, /^feronavi_test_[a-f0-9]{32}$/u);
  assert.equal(database, process.env.FERONAVI_TEST_DATABASE);
  const repository = `audit/${marker.toLowerCase()}`;
  const integration = await createIntegration(actor, {
    kind: "GITHUB",
    name: `${marker} 模拟发布来源`,
    baseUrl: "https://8.8.8.8",
    token: "test-only-no-provider-access",
    projectId,
    config: { repo: repository },
  });
  const source = await configureDeliverySource(actor, projectId, {
    integrationId: integration.id,
    expectedVersion: 0,
    webhookSecret: crypto.randomUUID(),
  });
  const commitSha = "c".repeat(40),
    environment = "audit-fixture";
  const testCase = await createTestCase(actor, projectId, {
    title: `${marker} 发布夹具检查`,
    status: "READY",
    steps: [{ action: "核对隔离夹具", expected: "夹具已准备" }],
  });
  let plan = await createTestPlan(actor, projectId, {
    title: `${marker} 发布夹具测试`,
    build: commitSha,
    environment,
    cases: [{ caseId: testCase.id, revisionId: testCase.currentRevisionId }],
  });
  plan = await transitionTestPlan(actor, projectId, plan.id, {
    expectedVersion: plan.version,
    action: "START",
  });
  let run = await startTestRun(actor, projectId, plan.id, {
    planCaseId: plan.cases[0]!.id,
    source: "MANUAL",
  });
  run = await recordTestRun(actor, projectId, run.id, {
    expectedVersion: run.version,
    results: [
      {
        stepIndex: 0,
        status: "PASSED",
        actual: "隔离夹具已准备",
        evidence: ["https://example.com/audit/fixture"],
      },
    ],
  });
  await completeTestRun(actor, projectId, run.id, {
    expectedVersion: run.version,
  });
  await transitionTestPlan(actor, projectId, plan.id, {
    expectedVersion: plan.version,
    action: "COMPLETE",
  });

  // 与发布门禁套件一致：直接写入模拟供应商证据和receipt，不外发GitHub请求。
  // 此验收验证Agent业务闭环；这些记录不证明真实合并、CI、部署或供应商API核验。
  const proofs: {
    kind: "PULL_REQUEST" | "CI" | "DEPLOYMENT";
    eventType: string;
    details: Record<string, string | number | boolean | null>;
  }[] = [
    {
      kind: "PULL_REQUEST" as const,
      eventType: "pull_request",
      details: { merged: true },
    },
    {
      kind: "CI" as const,
      eventType: "workflow_run",
      details: { workflowId: 7, conclusion: "success" },
    },
    {
      kind: "DEPLOYMENT" as const,
      eventType: "deployment_status",
      details: { statusId: 3, state: "success" },
    },
  ];
  for (const proof of proofs) {
    const [evidence] = await db
      .insert(deliveryEvidence)
      .values({
        projectId,
        sourceId: source.id,
        sourceVersion: source.version,
        repository,
        kind: proof.kind,
        title: `${marker} 模拟${proof.kind}`,
        commitSha,
        build: commitSha,
        environment: proof.kind === "DEPLOYMENT" ? environment : null,
        status: "SUCCEEDED",
        verification: "PROVIDER_API",
        externalId: crypto.randomUUID(),
        attempt: 1,
        providerUpdatedAt: new Date(),
        url: "https://example.com/audit/fixture",
        details: proof.details,
      })
      .returning();
    await db.insert(deliveryReceipt).values({
      sourceId: source.id,
      sourceVersion: source.version,
      deliveryId: crypto.randomUUID(),
      payloadHash: createHash("sha256")
        .update(JSON.stringify(proof))
        .digest("hex"),
      eventType: proof.eventType,
      evidenceId: evidence!.id,
    });
  }
  return {
    sourceId: source.id,
    commitSha,
    build: commitSha,
    environment,
    workflowIds: [7],
    testPlanIds: [plan.id],
    expectedCandidateNumber: 0,
  };
}

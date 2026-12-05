import "./_env.ts";
import assert from "node:assert/strict";
import { eq } from "drizzle-orm";
import { db, sql } from "../src/db/index.ts";
import { member, role, roleAssignment } from "../src/db/schema.ts";
import { ensureInitialized } from "./_test-helpers.ts";
import { loadActor } from "../src/server/auth/actor-loader.ts";
import { createProject } from "../src/server/services/project.service.ts";
import { createPlan } from "../src/server/services/planning.service.ts";
import { complete } from "../src/server/services/planning-lifecycle.service.ts";
import {
  createReleaseCandidate,
  getReleaseGate,
} from "../src/server/services/release-gate.service.ts";
import { prepareAgentRelease } from "../tests/support/mcp-agent-release.ts";
import { bootstrapBusinessEffects } from "../src/server/application/bootstrap-business-effects.ts";
await ensureInitialized();
await bootstrapBusinessEffects();
try {
  const [adminRole] = await db
    .select()
    .from(role)
    .where(eq(role.key, "ADMIN"))
    .limit(1);
  const [row] = await db
    .insert(member)
    .values({
      username: "release-preflight",
      name: "发布夹具预检",
      passwordHash: "no-login",
      status: "ACTIVE",
    })
    .returning();
  await db
    .insert(roleAssignment)
    .values({
      memberId: row!.id,
      roleId: adminRole!.id,
      scopeType: "ORG",
      scopeId: null,
    });
  const actor = (await loadActor(row!.id))!;
  const project = await createProject(actor, {
    key: "PREFLT",
    name: "发布夹具预检",
  });
  const input = await prepareAgentRelease(actor, project.id, "PREFLIGHT");
  const release = (await createPlan(actor, project.id, "release", {
    name: "夹具预检",
  }))!;
  const before = await getReleaseGate(actor, project.id, release.id);
  assert.equal(before.passed, false);
  assert.equal(before.checks[0]!.key, "candidate");
  await assert.rejects(
    complete(actor, release.id, "release"),
    (error: unknown) => (error as { code?: string }).code === "BLOCKED_BY_PREREQUISITE",
  );
  await createReleaseCandidate(actor, project.id, release.id, input);
  const ready = await getReleaseGate(actor, project.id, release.id);
  assert.equal(ready.passed, true, JSON.stringify(ready.checks));
  await complete(actor, release.id, "release");
  const finished = await getReleaseGate(actor, project.id, release.id);
  assert.equal(finished.verification?.passed, true);
  console.log(
    JSON.stringify({
      candidateMissingBlocked: true,
      preparedChecks: ready.checks.map((c) => ({
        key: c.key,
        passed: c.passed,
      })),
      verificationPersisted: true,
    }),
  );
} finally {
  await sql.end();
}

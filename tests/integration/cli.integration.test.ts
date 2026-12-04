import { expect, it } from "vitest";
import {
  createIsolatedDatabase,
  prepareDatabase,
  runNode,
} from "../support/isolated-database.ts";

it("CLI在真实Code MCP和随机新库完成任务、跨页报告、Agent回写及权限验收", async () => {
  const database = await createIsolatedDatabase();
  try {
    await prepareDatabase(database);
    const result = await runNode(["scripts/e2e-cli.ts"], database.env, 120_000);
    expect(result.stdout).toContain(
      "cli acceptance passed: 3 workflows and permission/recovery checks",
    );
  } finally {
    await database.cleanup();
  }
});

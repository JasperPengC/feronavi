// @vitest-environment node
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { randomUUID } from "node:crypto";

const mocks = vi.hoisted(() => ({ create: vi.fn() }));
vi.mock("../src/db/index.ts", () => ({
  createIndependentSql: mocks.create,
  sql: vi.fn(),
}));
import {
  recoverInterruptedAiCalls,
  settleAiCall,
} from "../src/server/services/ai-usage.service.ts";

let directory: string;
beforeEach(async () => {
  directory = await mkdtemp(join(tmpdir(), "ai-usage-settlement-"));
  vi.stubEnv("DATA_DIR", directory);
});

afterEach(async () => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  mocks.create.mockReset();
  vi.unstubAllEnvs();
  await rm(directory, { recursive: true, force: true });
});

it("数据库持续不可用时，返回前持久化白名单用量，供新进程恢复", async () => {
  vi.spyOn(console, "warn").mockImplementation(() => {});
  mocks.create.mockImplementation(() => ({
    begin: async () => {
      throw Error("database unavailable");
    },
    end: async () => {},
  }));
  const id = randomUUID();
  await settleAiCall(id, {
    ...outcome,
    secret: "not-for-journal",
  } as typeof outcome);
  const entries = await readdir(join(directory, "ai-usage-pending")).catch(
    () => [],
  );
  const pending = entries.filter((name) => name.endsWith(".json"));
  expect(pending).toHaveLength(1);
  const stored = await readFile(
    join(directory, "ai-usage-pending", pending[0]!),
    "utf8",
  );
  expect(JSON.parse(stored)).toMatchObject({
    callId: id,
    outcome: { status: "SUCCEEDED", totalTokens: 4 },
  });
  expect(stored).not.toContain("not-for-journal");
});
const outcome = {
  status: "SUCCEEDED" as const,
  inputTokens: 3,
  outputTokens: 1,
  cachedInputTokens: 0,
  totalTokens: 4,
};

it("结算瞬时故障后重试保存已知用量，不要求供应商重新请求", async () => {
  const id = randomUUID();
  const persisted: unknown[][] = [];
  let attempts = 0;
  mocks.create.mockImplementation(() => ({
    begin: async (run: (sql: unknown) => Promise<void>) => {
      if (++attempts === 1) throw Error("temporary database disconnect");
      return run(
        async (_strings: TemplateStringsArray, ...values: unknown[]) => {
          persisted.push(values);
          return [{ member_id: null }];
        },
      );
    },
    end: async () => {},
  }));
  await settleAiCall(id, outcome);
  expect(attempts).toBe(2);
  expect(persisted[0]).toEqual(
    expect.arrayContaining(["SUCCEEDED", 3, 1, 0, 4, id]),
  );
  expect(
    (await readdir(join(directory, "ai-usage-pending"))).filter((name) =>
      name.endsWith(".json"),
    ),
  ).toHaveLength(0);
});

it("持续结算故障有界退出，不能把模型成功变成模型重试或泄露异常内容", async () => {
  const warning = vi.spyOn(console, "warn").mockImplementation(() => {});
  mocks.create.mockImplementation(() => ({
    begin: async () => {
      throw Error("secret connection details");
    },
    end: async () => {},
  }));
  const pending = settleAiCall(randomUUID(), outcome);
  await expect(pending).resolves.toBeUndefined();
  expect(mocks.create).toHaveBeenCalledTimes(3);
  expect(warning).toHaveBeenCalledTimes(1);
  expect(JSON.stringify(warning.mock.calls)).not.toContain("secret");
});

it("磁盘写入失败仍可结算数据库，不把供应商成功变成重试", async () => {
  const warning = vi.spyOn(console, "warn").mockImplementation(() => {});
  const blocked = join(directory, "not-a-directory");
  await writeFile(blocked, "fixture");
  vi.stubEnv("DATA_DIR", blocked);
  mocks.create.mockImplementation(() => ({
    begin: async (run: (sql: unknown) => Promise<boolean>) =>
      run(async () => [{ member_id: null }]),
    end: async () => {},
  }));
  await expect(settleAiCall(randomUUID(), outcome)).resolves.toBeUndefined();
  expect(mocks.create).toHaveBeenCalledTimes(1);
  expect(warning).toHaveBeenCalledTimes(1);
  expect(warning.mock.calls[0]![0]).toContain("日志落盘失败");
});

it("日志目录不可读时，中断恢复仍继续，不阻断整个任务 worker", async () => {
  vi.spyOn(console, "warn").mockImplementation(() => {});
  const blocked = join(directory, "not-a-directory");
  await writeFile(blocked, "fixture");
  vi.stubEnv("DATA_DIR", blocked);
  const query = Object.assign(
    vi.fn(async () => []),
    { end: async () => {} },
  );
  mocks.create.mockReturnValue(query);
  await expect(recoverInterruptedAiCalls()).resolves.toBeUndefined();
  expect(query).toHaveBeenCalledTimes(1);
});

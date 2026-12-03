// @vitest-environment node
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import {
  mkdtemp,
  readFile,
  readdir,
  rename,
  rm,
  stat,
  symlink,
  utimes,
  writeFile,
} from "node:fs/promises";
import { randomUUID } from "node:crypto";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import {
  acknowledgeAiCallOutcome,
  persistAiCallOutcome,
  replayAiCallOutcomes,
} from "../src/server/services/ai-usage-journal.ts";

let directory: string;
const outcome = {
  status: "SUCCEEDED" as const,
  inputTokens: 4,
  outputTokens: 2,
  cachedInputTokens: null,
  totalTokens: 6,
};
beforeEach(async () => {
  directory = await mkdtemp(join(tmpdir(), "ai-journal-"));
  vi.stubEnv("DATA_DIR", directory);
  vi.spyOn(console, "warn").mockImplementation(() => {});
});
afterEach(async () => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  await rm(directory, { recursive: true, force: true });
});
const files = async () =>
  (await readdir(join(directory, "ai-usage-pending"))).filter((name) =>
    name.endsWith(".json"),
  );

it("仅保存白名单和原始结束时间，文件及目录私有，确认删除可重复", async () => {
  const id = randomUUID(),
    at = new Date("2026-12-01T00:00:00Z");
  const path = await persistAiCallOutcome(
    id,
    {
      ...outcome,
      prompt: "secret",
      apiKey: "secret",
      returnedModel: "m".repeat(130),
      errorCode: "not valid",
    } as typeof outcome,
    at,
  );
  const text = await readFile(path, "utf8");
  expect(text).not.toContain("secret");
  expect(JSON.parse(text)).toEqual({
    version: 1,
    callId: id,
    finishedAt: at.toISOString(),
    outcome: { ...outcome, returnedModel: "m".repeat(120) },
  });
  expect((await stat(path)).mode & 0o777).toBe(0o600);
  expect((await stat(join(directory, "ai-usage-pending"))).mode & 0o777).toBe(
    0o700,
  );
  await acknowledgeAiCallOutcome(path);
  await acknowledgeAiCallOutcome(path);
  expect(await files()).toHaveLength(0);
});

it("数据库故障保留待补记日志，随后恢复成功才删除", async () => {
  await persistAiCallOutcome(randomUUID(), outcome, new Date());
  expect(
    await replayAiCallOutcomes(async () => {
      throw Error("secret database url");
    }),
  ).toMatchObject({ failed: 1, replayed: 0 });
  expect(await files()).toHaveLength(1);
  expect(JSON.stringify(vi.mocked(console.warn).mock.calls)).not.toContain(
    "secret",
  );
  expect(
    await replayAiCallOutcomes(async (entry) => {
      expect(entry.outcome.totalTokens).toBe(6);
      return true;
    }),
  ).toMatchObject({ replayed: 1 });
  expect(await files()).toHaveLength(0);
});

it("坏文件和缺少账本的日志隔离保留，不阻塞其他调用", async () => {
  const bad = await persistAiCallOutcome(randomUUID(), outcome, new Date());
  await writeFile(bad, "{broken");
  const missing = randomUUID();
  await persistAiCallOutcome(missing, outcome, new Date());
  await persistAiCallOutcome(randomUUID(), outcome, new Date());
  const result = await replayAiCallOutcomes(
    async (entry) => entry.callId !== missing,
  );
  expect(result).toEqual({
    replayed: 1,
    quarantined: 1,
    missing: 1,
    failed: 0,
  });
  expect(await files()).toHaveLength(0);
  expect(
    await readdir(join(directory, "ai-usage-pending", "quarantine")),
  ).toHaveLength(2);
});

it("拒绝符号链接和过大记录，不能读写链接目标", async () => {
  const path = await persistAiCallOutcome(randomUUID(), outcome, new Date());
  const target = join(directory, "target");
  await writeFile(target, "private value");
  await rm(path);
  await symlink(target, path);
  const large = await persistAiCallOutcome(randomUUID(), outcome, new Date());
  await writeFile(large, "x".repeat(5000));
  const apply = vi.fn(async () => true);
  expect(await replayAiCallOutcomes(apply)).toMatchObject({
    quarantined: 2,
    replayed: 0,
  });
  expect(apply).not.toHaveBeenCalled();
  expect(await readFile(target, "utf8")).toBe("private value");
});

it("正在写入的临时文件跳过，崩溃遗留完整临时文件可恢复", async () => {
  const path = await persistAiCallOutcome(randomUUID(), outcome, new Date());
  const temporary = path.replace(/\.json$/u, ".tmp");
  await rename(path, temporary);
  const apply = vi.fn(async () => true);
  expect(await replayAiCallOutcomes(apply)).toMatchObject({ replayed: 0 });
  const old = new Date(Date.now() - 20 * 60_000);
  await utimes(temporary, old, old);
  expect(await replayAiCallOutcomes(apply)).toMatchObject({ replayed: 1 });
  expect(apply).toHaveBeenCalledTimes(1);
});

it("每批数量有界，多个恢复者并发确认不会报文件已删除", async () => {
  for (let i = 0; i < 3; i++)
    await persistAiCallOutcome(randomUUID(), outcome, new Date());
  expect(await replayAiCallOutcomes(async () => true, 1)).toMatchObject({
    replayed: 1,
  });
  expect(await files()).toHaveLength(2);
  const results = await Promise.all([
    replayAiCallOutcomes(async () => true),
    replayAiCallOutcomes(async () => true),
  ]);
  expect(results.every((result) => result.failed === 0)).toBe(true);
  expect(await files()).toHaveLength(0);
});

it("文件名调用 ID 与内容不一致时隔离，不使用伪造的结算目标", async () => {
  const path = await persistAiCallOutcome(randomUUID(), outcome, new Date());
  const payload = JSON.parse(await readFile(path, "utf8"));
  payload.callId = randomUUID();
  await writeFile(path, JSON.stringify(payload));
  const apply = vi.fn(async () => true);
  expect(await replayAiCallOutcomes(apply)).toMatchObject({ quarantined: 1 });
  expect(apply).not.toHaveBeenCalled();
  expect(
    await readFile(
      join(
        directory,
        "ai-usage-pending",
        "quarantine",
        basename(path) + ".invalid",
      ),
      "utf8",
    ),
  ).toContain(payload.callId);
});

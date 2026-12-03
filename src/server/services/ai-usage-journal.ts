import { randomUUID } from "node:crypto";
import { constants } from "node:fs";
import { chmod, mkdir, open, opendir, rename, unlink } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { z } from "zod";
import { normalizeAiUsage, type AiCallOutcome } from "../../shared/ai-usage.ts";

const token = z
  .number()
  .int()
  .nonnegative()
  .max(Number.MAX_SAFE_INTEGER)
  .nullable();
const entrySchema = z
  .object({
    version: z.literal(1),
    callId: z.string().uuid(),
    finishedAt: z.string().datetime(),
    outcome: z
      .object({
        status: z.enum(["SUCCEEDED", "FAILED", "CANCELLED", "INTERRUPTED"]),
        inputTokens: token,
        outputTokens: token,
        cachedInputTokens: token,
        totalTokens: token,
        errorCode: z
          .string()
          .regex(/^[A-Z0-9_]{1,80}$/u)
          .optional(),
        returnedModel: z.string().max(120).nullable().optional(),
      })
      .strict(),
  })
  .strict();
export type AiUsageJournalEntry = z.infer<typeof entrySchema>;
const root = () =>
  join(
    resolve(process.env.DATA_DIR ?? "/tmp/feronavi-data"),
    "ai-usage-pending",
  );
const namePattern = /^[a-f0-9-]{36}-[a-f0-9-]{36}\.(json|tmp)$/u;
const isMissing = (error: unknown) =>
  (error as NodeJS.ErrnoException)?.code === "ENOENT";

async function syncDirectory(directory: string) {
  const handle = await open(directory, "r");
  try {
    await handle.sync();
  } finally {
    await handle.close();
  }
}
async function privateDirectory(directory: string) {
  await mkdir(directory, { recursive: true, mode: 0o700 });
  await chmod(directory, 0o700);
  await syncDirectory(dirname(directory));
}

/** 发布前落盘；日志只接收白名单字段，永远不保存回答、提示词和密钥。 */
export async function persistAiCallOutcome(
  callId: string,
  outcome: AiCallOutcome,
  finishedAt: Date,
) {
  const entry = entrySchema.parse({
    version: 1,
    callId,
    finishedAt: finishedAt.toISOString(),
    outcome: {
      ...normalizeAiUsage({ ...outcome }),
      status: outcome.status,
      errorCode: outcome.errorCode?.match(/^[A-Z0-9_]{1,80}$/u)?.[0],
      returnedModel: outcome.returnedModel?.slice(0, 120) ?? null,
    },
  });
  const directory = root();
  await privateDirectory(directory);
  const base = join(directory, `${callId}-${randomUUID()}`);
  const temporary = `${base}.tmp`,
    path = `${base}.json`;
  const file = await open(temporary, "wx", 0o600);
  try {
    await file.writeFile(JSON.stringify(entry) + "\n", "utf8");
    await file.sync();
  } finally {
    await file.close();
  }
  // 崩溃遗留的完整临时文件也会恢复；半写文件隔离保存。
  await rename(temporary, path);
  await syncDirectory(directory);
  return path;
}

export async function acknowledgeAiCallOutcome(path: string) {
  try {
    await unlink(path);
  } catch (error) {
    if (!isMissing(error)) throw error;
  }
  await syncDirectory(dirname(path));
}

class InvalidJournal extends Error {}
async function readEntry(path: string, name: string) {
  const handle = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW);
  try {
    const stat = await handle.stat();
    if (!stat.isFile() || stat.size > 4096) throw new InvalidJournal();
    // 正在写入的临时文件不能抢先恢复。15 分钟后视为进程遗留。
    if (name.endsWith(".tmp") && stat.mtimeMs > Date.now() - 15 * 60_000)
      return null;
    let value: unknown;
    try {
      value = JSON.parse(await handle.readFile("utf8"));
    } catch {
      throw new InvalidJournal();
    }
    const parsed = entrySchema.safeParse(value);
    if (!parsed.success || parsed.data.callId !== name.slice(0, 36))
      throw new InvalidJournal();
    return parsed.data;
  } finally {
    await handle.close();
  }
}
async function quarantine(
  directory: string,
  name: string,
  reason: "invalid" | "missing-record",
) {
  const destination = join(directory, "quarantine");
  await privateDirectory(destination);
  try {
    await rename(join(directory, name), join(destination, `${name}.${reason}`));
  } catch (error) {
    if (!isMissing(error)) throw error;
  }
  await syncDirectory(destination);
  await syncDirectory(directory);
}

/** 每批有界；数据库拒绝结算时保留原文件，等待下轮。多 worker 由账本事务去重。 */
export async function replayAiCallOutcomes(
  apply: (entry: AiUsageJournalEntry) => Promise<boolean>,
  limit = 100,
) {
  const stats = { replayed: 0, quarantined: 0, missing: 0, failed: 0 };
  const directory = root();
  let entries;
  try {
    entries = await opendir(directory);
  } catch (error) {
    if (isMissing(error)) return stats;
    throw error;
  }
  let inspected = 0;
  for await (const item of entries) {
    if (!namePattern.test(item.name)) continue;
    if (++inspected > limit) break;
    const path = join(directory, item.name);
    let entry;
    try {
      if (!item.isFile()) throw new InvalidJournal();
      entry = await readEntry(path, item.name);
    } catch (error) {
      if (isMissing(error)) continue;
      if (
        !(error instanceof InvalidJournal) &&
        (error as NodeJS.ErrnoException).code !== "ELOOP"
      )
        throw error;
      await quarantine(directory, item.name, "invalid");
      stats.quarantined++;
      console.warn("[ai-usage] 损坏的待结算日志已隔离", { file: item.name });
      continue;
    }
    if (!entry) continue;
    try {
      if (await apply(entry)) {
        await acknowledgeAiCallOutcome(path);
        stats.replayed++;
      } else {
        await quarantine(directory, item.name, "missing-record");
        stats.missing++;
        console.warn("[ai-usage] 待结算日志缺少对应账本，已隔离保留", {
          callId: entry.callId,
        });
      }
    } catch {
      stats.failed++;
      console.warn("[ai-usage] 待结算日志补记失败，下轮恢复", {
        callId: entry.callId,
      });
      break;
    }
  }
  return stats;
}

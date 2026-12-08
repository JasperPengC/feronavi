// @vitest-environment node
import { expect, it } from "vitest";
import { spawnSync } from "node:child_process";
import { runBoundedProcess } from "../scripts/lib/bounded-process.mjs";

function expectStopped(pid: number) {
  const state = spawnSync("ps", ["-o", "stat=", "-p", String(pid)], { encoding: "utf8" }).stdout.trim();
  expect(state === "" || state.startsWith("Z")).toBe(true);
}

it("超时会杀掉忽略 TERM 的 shell 和子进程，返回有限输出", async () => {
  const started = Date.now();
  const result = await runBoundedProcess("env", ["LC_ALL=C", "bash", "-c", "trap '' TERM; sleep 30 & child=$!; echo $child; wait"], { timeoutMs: 100, graceMs: 100 });
  expect(result.timedOut).toBe(true);
  expect(Date.now() - started).toBeLessThan(3000);
  const pid = Number(result.output.trim());
  expect(pid).toBeGreaterThan(0);
  expectStopped(pid);
});

it("主进程 TERM 退出后仍终止忽略 TERM 且不占输出管道的后代", async () => {
  const result = await runBoundedProcess("env", ["LC_ALL=C", "bash", "-c", "trap 'exit 143' TERM; bash -c 'trap \"\" TERM; exec sleep 30' >/dev/null 2>&1 & echo $!; wait"], { timeoutMs: 150, graceMs: 100 });
  expect(result.timedOut).toBe(true);
  const pid = Number(result.output.trim());
  try { expectStopped(pid); }
  finally { try { process.kill(pid, "SIGKILL"); } catch { /* 已退出 */ } }
});

it("正常退出保留退出码与输出", async () => {
  const result = await runBoundedProcess("env", ["LC_ALL=C", "bash", "-c", "printf ready; exit 7"], { timeoutMs: 1000 });
  expect(result).toMatchObject({ code: 7, output: "ready", timedOut: false });
});

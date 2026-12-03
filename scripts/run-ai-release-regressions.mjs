/** Code Mode 与模型统计发布回归；全部使用隔离数据库，不请求真实模型。 */
import { spawnSync } from "node:child_process";

const suites = [
  "e2e-code-mode.ts",
  "e2e-code-mode-repo.ts",
  "e2e-code-mode-permissions.ts",
  "e2e-code-mode-faults.ts",
  "e2e-assistant-code-mode.ts",
  "e2e-assistant-quality-read.ts",
  "e2e-ai-usage.ts",
  "e2e-ai-usage-adversarial.ts",
  "e2e-ai-usage-recovery.ts",
  "e2e-ai-embedding-change.ts",
];
for (const suite of suites) {
  console.log(`运行 AI 发布回归：${suite}`);
  const result = spawnSync(process.execPath, ["scripts/run-isolated-test.ts", `scripts/${suite}`], { env: process.env, stdio: "inherit" });
  if (result.error) throw result.error;
  if (result.status !== 0) process.exit(result.status ?? 1);
}
console.log(`AI 发布回归完成：${suites.length} 套通过。`);

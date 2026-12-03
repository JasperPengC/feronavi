import "../_env.ts";
import { sql } from "../../src/db/index.ts";
import {
  finishAiCall,
  recoverPendingAiCalls,
  settleAiCall,
} from "../../src/server/services/ai-usage.service.ts";
import { persistAiCallOutcome } from "../../src/server/services/ai-usage-journal.ts";

const [mode, callId] = process.argv.slice(2);
const outcome = {
  status: "SUCCEEDED" as const,
  inputTokens: 5,
  outputTokens: 2,
  cachedInputTokens: 0,
  totalTokens: 7,
};
try {
  if (mode === "recover") {
    process.send?.({ type: "done", stats: await recoverPendingAiCalls() });
  } else if (mode === "settle") {
    await settleAiCall(callId!, outcome);
    process.send?.({ type: "done" });
  } else if (mode === "commit-without-ack") {
    const at = new Date();
    await persistAiCallOutcome(callId!, outcome, at);
    await finishAiCall(callId!, outcome, at);
    process.send?.({ type: "committed" });
    // 测试父进程在数据库已提交、日志尚未删除的真实窗口发送 SIGKILL。
    await new Promise(() => {
      setInterval(() => {}, 1000);
    });
  } else throw Error("未知测试模式");
} finally {
  await sql.end();
}

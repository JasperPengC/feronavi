import { randomUUID } from "node:crypto";
import { createInterface } from "node:readline";
import { CliError } from "./errors.mjs";
import { safeText } from "./output.mjs";
function verified(state) {
  return (
    state?.status === "succeeded" &&
    Array.isArray(state.steps) &&
    state.steps.length > 0 &&
    state.steps.every(
      (step) => step.status === "succeeded" && step.verification === "verified",
    ) &&
    state.document?.steps?.length === state.steps.length
  );
}
export async function commitPlan(client, id, options, stdin, stderr) {
  const requestId = options["request-id"] ?? randomUUID();
  const state = await client.resource("plans", id, requestId);
  if (
    state.document?.id !== id ||
    state.hash !== options.hash ||
    state.document?.version !== options.version ||
    !Array.isArray(state.document.steps) ||
    !state.document.steps.length
  )
    throw new CliError(
      "VERSION_CONFLICT",
      "计划 ID、hash 或 version 不匹配，无法提交",
      1,
      requestId,
    );
  if (state.status === "succeeded")
    return {
      value: { receipt: null, state },
      exitCode: verified(state) ? 0 : 5,
    };
  if (state.status !== "prepared")
    return { value: { receipt: null, state }, exitCode: 5 };
  stderr.write(safeText(JSON.stringify(state.document, null, 2)) + "\n");
  if (!stdin.isTTY || !stderr.isTTY)
    throw new CliError(
      "CONFIRMATION_REQUIRED",
      "提交需要 stdin 和 stderr TTY，并由用户确认完整计划",
      5,
      requestId,
    );
  const confirmed = await new Promise((resolve) => {
    const lines = createInterface({ input: stdin, terminal: false });
    let done = false;
    const finish = (value) => {
      if (done) return;
      done = true;
      client.signal?.removeEventListener("abort", interrupt);
      stdin.removeListener("error", interrupt);
      lines.close();
      resolve(value);
    };
    const interrupt = () => finish(false);
    client.signal?.addEventListener("abort", interrupt, { once: true });
    if (client.signal?.aborted) interrupt();
    lines.once("line", (line) => finish(line.trim() === "yes"));
    lines.once("close", () => finish(false));
    lines.once("SIGINT", () => finish(false));
    stdin.once("error", interrupt);
    stderr.write("输入 yes 确认提交以上完整计划：");
  });
  if (client.signal?.aborted)
    throw new CliError("CANCELLED", "请求已中断；计划尚未提交", 130, requestId);
  if (!confirmed)
    throw new CliError(
      "CONFIRMATION_REQUIRED",
      "未取得明确确认，计划尚未提交",
      5,
      requestId,
    );
  const receipt = await client.tool(
    "code.commit",
    {
      requestId,
      planId: id,
      hash: options.hash,
      version: options.version,
      userConfirmed: true,
    },
    requestId,
  );
  const saved = await client.resource("plans", id, requestId);
  const success =
    verified(saved) &&
    !receipt.execution.incomplete &&
    receipt.execution.status === "succeeded";
  return { value: { receipt, state: saved }, exitCode: success ? 0 : 5 };
}

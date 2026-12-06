import { execFileSync } from "node:child_process";
import { existsSync } from "node:fs";

/** 一个失败不能跳过本次凭据、进程或连接的后续清理。 */
export async function cleanupClientRun(actions) {
  const errors = [];
  for (const [name, action] of actions) {
    try { await action(); } catch { errors.push(name); }
  }
  return errors;
}

/** 只从完整TOML解析结果输出服务名字，不输出配置值或凭据；解析不明时拒绝调用客户端。 */
export function codexServerNames(path, pythonBin = process.env.PYTHON_BIN ?? "python3") {
  if (!existsSync(path)) return [];
  try {
    const names = JSON.parse(execFileSync(pythonBin, ["-c", "import json,sys,tomllib; f=open(sys.argv[1],'rb'); c=tomllib.load(f); print(json.dumps(list(c.get('mcp_servers',{}))))", path], { encoding: "utf8", timeout: 10_000, stdio: ["ignore", "pipe", "pipe"] }));
    if (!Array.isArray(names) || names.some(name => typeof name !== "string")) throw new Error();
    return names;
  } catch { throw new Error("CODEX_CONFIG_PARSE_UNAVAILABLE"); }
}

export function representativeTaskPassed(metrics) {
  const writeAt = metrics.findIndex(metric => metric.toolName === "workitem.comment" && metric.success);
  if (writeAt < 0) return false;
  const before = metrics.slice(0, writeAt), after = metrics.slice(writeAt + 1);
  return ["whoami", "project.get", "workitem.get"].every(name => before.some(metric => metric.toolName === name && metric.success))
    && ["workitem.comments", "workitem.get"].every(name => after.some(metric => metric.toolName === name && metric.success));
}

/** Codex -c 的路径语法不是TOML引用键；不能安全禁用的名字须先拒绝。 */
export function codexDisableOverrides(names) {
  if (names.some(name => !/^[A-Za-z0-9_-]+$/u.test(name))) throw new Error("CODEX_CONFIG_NAME_UNSUPPORTED");
  return names.filter(name => name !== "feronavi").flatMap(name => ["-c", `mcp_servers.${name}.enabled=false`]);
}

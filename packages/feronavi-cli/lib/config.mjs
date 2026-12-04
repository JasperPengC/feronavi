import {
  readFile,
  mkdir,
  writeFile,
  rename,
  chmod,
  unlink,
} from "node:fs/promises";
import { homedir } from "node:os";
import { join, dirname } from "node:path";
import { randomUUID } from "node:crypto";
import { configError } from "./errors.mjs";
import { number, uuid } from "./args.mjs";
export function configPath(env) {
  return (
    env.FERONAVI_CONFIG ||
    join(
      env.XDG_CONFIG_HOME || join(env.HOME || homedir(), ".config"),
      "feronavi",
      "config.json",
    )
  );
}
export async function loadConfig(env) {
  try {
    const value = JSON.parse(await readFile(configPath(env), "utf8"));
    if (!value || Array.isArray(value) || typeof value !== "object")
      throw configError();
    return value;
  } catch (error) {
    if (error.code === "ENOENT") return {};
    throw configError();
  }
}
export function resolveConfig(options, env, saved) {
  const source =
    options.url !== undefined || options.endpoint !== undefined
      ? options
      : env.FERONAVI_URL || env.FERONAVI_ENDPOINT
        ? { url: env.FERONAVI_URL, endpoint: env.FERONAVI_ENDPOINT }
        : saved;
  if (source.url && source.endpoint) throw configError();
  const address = source.endpoint || source.url;
  let parsed;
  try {
    parsed = new URL(address);
  } catch {
    throw configError();
  }
  if (
    !["http:", "https:"].includes(parsed.protocol) ||
    parsed.username ||
    parsed.password ||
    parsed.search ||
    parsed.hash
  )
    throw configError();
  const base = parsed.toString().replace(/\/+$/u, "");
  const token = options.token ?? env.FERONAVI_TOKEN ?? saved.token;
  if (typeof token !== "string" || !token || /[\r\n\u0000]/u.test(token))
    throw configError();
  const project = options.project ?? env.FERONAVI_PROJECT ?? saved.project;
  if (project !== undefined && !uuid(project)) throw configError();
  let timeout;
  try {
    timeout = number(
      options.timeout ??
        env.FERONAVI_REQUEST_TIMEOUT_MS ??
        saved.timeout ??
        120000,
      1,
      600000,
    );
  } catch {
    throw configError();
  }
  return {
    endpoint: source.endpoint ? base : `${base}/api/v1/mcp/code`,
    token,
    project,
    timeout,
  };
}
export async function saveConfig(env, config) {
  const path = configPath(env),
    dir = dirname(path),
    temp = `${path}.${randomUUID()}.tmp`;
  try {
    await mkdir(dir, { recursive: true, mode: 0o700 });
    await chmod(dir, 0o700);
    await writeFile(temp, JSON.stringify(config) + "\n", {
      mode: 0o600,
      flag: "wx",
    });
    await rename(temp, path);
    await chmod(path, 0o600);
  } catch {
    throw configError();
  } finally {
    await unlink(temp).catch(() => {});
  }
}
export async function logout(env) {
  try {
    await unlink(configPath(env));
  } catch (error) {
    if (error.code !== "ENOENT") throw configError();
  }
}

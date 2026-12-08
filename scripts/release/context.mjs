import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { createReadStream } from "node:fs";
import { lstat, readFile, readdir, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { Readable } from "node:stream";
import { promisify } from "node:util";

export const repository = "JasperPengC/feronavi";
export const architectures = ["amd64", "arm64"];
export const sha256 = /^[a-f0-9]{64}$/u;
export const digestPattern = /^sha256:[a-f0-9]{64}$/u;
const versionPattern = /^(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)$/u;
const exec = promisify(execFile);
const releaseSecrets = ["GHCR_RELEASE_TOKEN", "WEBSITE_RELEASE_TOKEN", "PROFILE_RELEASE_TOKEN", "GH_TOKEN", "GITHUB_TOKEN", "GH_ENTERPRISE_TOKEN"];

export function requireRelease(condition, message) {
  if (!condition) throw new Error(message);
}

export function exactlyKeys(value, keys, label) {
  requireRelease(value && typeof value === "object" && !Array.isArray(value), `${label} 缺少记录`);
  requireRelease(Object.keys(value).length === keys.length && keys.every(key => Object.hasOwn(value, key)),
    `${label} 包含缺失或意外字段`);
}

export async function ordinaryFile(path) {
  const entry = await lstat(path);
  requireRelease(entry.isFile(), `必须为普通文件：${path}`);
  return entry;
}

export async function readJson(path) {
  await ordinaryFile(path);
  return JSON.parse(await readFile(path, "utf8"));
}

export function writeJson(path, value) {
  return writeFile(path, JSON.stringify(value, null, 2) + "\n", { flag: "wx" });
}

export const hashBytes = value => createHash("sha256").update(value).digest("hex");

export async function fileHash(path, algorithm = "sha256", encoding = "hex") {
  await ordinaryFile(path);
  const hash = createHash(algorithm);
  for await (const chunk of createReadStream(path)) hash.update(chunk);
  return hash.digest(encoding);
}

export async function measureResponse(response) {
  requireRelease(response.body, "下载缺少响应内容");
  const hash = createHash("sha256");
  let bytes = 0;
  for await (const chunk of Readable.fromWeb(response.body)) {
    bytes += chunk.length;
    hash.update(chunk);
  }
  return { bytes, sha256: hash.digest("hex") };
}

export async function filesNamed(directory, names) {
  const paths = [];
  for (const entry of await readdir(directory, { withFileTypes: true })) {
    const path = join(directory, entry.name);
    if (entry.isDirectory()) paths.push(...await filesNamed(path, names));
    else if (names.includes(entry.name)) {
      await ordinaryFile(path);
      paths.push(path);
    }
  }
  return paths.sort();
}

async function sourceVersions(root) {
  const version = (await readJson(join(root, "package.json"))).version;
  requireRelease(typeof version === "string" && versionPattern.test(version), "package.json 缺少可发布的固定版本");
  const compose = await readFile(join(root, "compose.yaml"), "utf8");
  const components = {
    application: ["feronavi-app", "FERONAVI_VERSION"],
    database: ["feronavi-db", "FERONAVI_DB_VERSION"],
    cache: ["feronavi-cache", "FERONAVI_CACHE_VERSION"],
  };
  const images = Object.fromEntries(Object.entries(components).map(([key, [name, variable]]) => {
    const prefix = 'image: ghcr.io/${FERONAVI_GH_OWNER:-feronavi}/' + name + ':${' + variable + ':-';
    const matches = compose.split("\n").map(line => line.trim()).filter(line => line.startsWith(prefix));
    const tags = [...new Set(matches.map(line => line.slice(prefix.length).replace(/\}$/u, "")))];
    const tag = tags[0];
    requireRelease(tags.length === 1 && /^(?:\d+-)?\d+\.\d+\.\d+$/u.test(tag),
      `Compose 缺少 ${name} 的固定镜像版本`);
    return [key, { name: `ghcr.io/feronavi/${name}`, localTag: `${name}:ci`, version: tag }];
  }));
  requireRelease(images.application.version === version, "Compose 应用版本与 package.json 不一致");
  const packages = await Promise.all(["feronavi-cli", "feronavi-mcp"].map(async name => {
    const { name: actualName, version: pkgVersion } = await readJson(join(root, "packages", name, "package.json"));
    requireRelease(actualName === name && typeof pkgVersion === "string" && versionPattern.test(pkgVersion), `${name} 包身份无效`);
    return { name, version: pkgVersion, archive: `${name}-${pkgVersion}.tgz` };
  }));
  return { version, images, packages };
}

export async function makeContext(options = {}) {
  const { env = process.env } = options;
  const ctx = await createReleaseContext({ ...options, commitSha: env.GITHUB_SHA, runId: env.GITHUB_RUN_ID });
  requireRelease(env.GITHUB_ACTIONS === "true" && env.GITHUB_REPOSITORY === repository,
    `发布脚本只能在 ${repository} 的 GitHub Actions 运行`);
  requireRelease(env.GITHUB_EVENT_NAME === "push" && env.GITHUB_REF_TYPE === "tag" && env.GITHUB_REF === `refs/tags/v${ctx.version}`,
    `此命令需要推送精确版本标签 refs/tags/v${ctx.version}`);
  requireRelease(env.GITHUB_RUN_ATTEMPT === "1", "GITHUB_RUN_ATTEMPT 必须为 1");
  return ctx;
}

export async function createReleaseContext({ root = process.cwd(), env = process.env, commitSha, runId, run, http } = {}) {
  root = resolve(root);
  const source = await sourceVersions(root);
  const identity = { schema: 1, commitSha, version: source.version, runId, attempt: 1 };
  requireRelease(typeof identity.commitSha === "string" && /^[a-f0-9]{40}$/u.test(identity.commitSha) &&
    typeof identity.runId === "string" && /^[1-9][0-9]*$/u.test(identity.runId), "Actions 提交 SHA 或运行 ID 无效");

  const publicEnv = Object.fromEntries(Object.entries(env).filter(([key]) => !releaseSecrets.includes(key)));
  if (!run) run = async (program, args, options = {}) => {
    try {
      const pending = exec(program, args, {
        cwd: root, env: { ...publicEnv, ...options.env }, timeout: options.timeout ?? 300_000,
        maxBuffer: options.maxBuffer ?? 16 * 1024 * 1024, encoding: options.encoding ?? "utf8",
      });
      if (options.stdin !== undefined) {
        pending.child.stdin.on("error", () => {});
        pending.child.stdin.end(options.stdin);
      }
      return (await pending).stdout;
    } catch (error) {
      if (options.diagnostics) {
        const raw = String(error.stderr ?? "").trim().split("\n").slice(-8).join("\n");
        const redacted = releaseSecrets.map(key => env[key]).filter(Boolean)
          .reduce((detail, secret) => detail.replaceAll(secret, "[redacted]"), raw);
        if (redacted) process.stderr.write(redacted + "\n");
      }
      throw new Error(`${program} ${options.operation ?? args[0]} 失败（${error.code ?? error.signal ?? "未知状态"}）`, { cause: error });
    }
  };
  const request = async (url, options = {}) => {
    try {
      return await (http ?? fetch)(url, { redirect: "error", signal: AbortSignal.timeout(120_000), ...options });
    } catch (error) {
      // A request error may embed authorization material or a signed download URL.
      throw new Error(`HTTPS 请求失败：${new URL(url).hostname}`, { cause: error });
    }
  };
  const dir = resolve(root, env.RELEASE_DIR ?? ".cache/release");
  return {
    ...source, root, dir, input: resolve(root, env.RELEASE_INPUT_DIR ?? dir), env, run, request, identity,
    tag: `v${source.version}`,
  };
}

export function requireArchitecture(ctx) {
  const arch = ctx.env.CANDIDATE_ARCH;
  requireRelease(architectures.includes(arch), "CANDIDATE_ARCH 必须为 amd64 或 arm64");
  return arch;
}

export function checkIdentity(record, ctx, arch) {
  for (const [key, expected] of Object.entries(ctx.identity)) {
    requireRelease(record?.[key] === expected, `发布产物身份 ${key} 不一致`);
  }
  if (arch) requireRelease(record.arch === arch, "发布产物架构与文件名或 runner 不一致");
}

export function candidateTag(ctx, image, arch) {
  return `rc-${image.version}-${ctx.identity.runId}-1${arch ? `-${arch}` : ""}`;
}

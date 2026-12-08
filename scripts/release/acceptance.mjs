import { createWriteStream } from "node:fs";
import { mkdir, mkdtemp, readdir, rm } from "node:fs/promises";
import { dirname, join } from "node:path";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import { inspectImage, readCandidates } from "./candidates.mjs";
import { exactlyKeys, fileHash, readJson, requireArchitecture, requireRelease, sha256, writeJson } from "./context.mjs";
import { checkRegistryCandidates, registry } from "./registry.mjs";

const integrityPattern = /^sha512-[A-Za-z0-9+/]{86}==$/u;
const npmRegistry = "https://registry.npmjs.org";
const requiredChecks = [
  "Docker 应用镜像使用非 root 用户",
  "app 镜像架构与目标一致",
  "worker 镜像架构与目标一致",
  "db 镜像架构与目标一致",
  "cache 镜像架构与目标一致",
  "Docker 初始化完成",
  "CLI 公开包连接候选镜像并复核身份",
  "CLI 项目白名单仅返回本次项目",
  "CLI 准备完整写入计划",
  "CLI 准备计划不提前写入业务数据",
  "发布后的 npx 包启动并完成 MCP 初始化",
  "发布后的 npx 包发现完整 MCP 工具契约",
  "发布后的 npx 包写入 Docker 业务数据",
  "Docker REST 可复读 npx 写入",
  "本轮 Docker 容器已清理",
];

export function checkReportChecks(checks) {
  requireRelease(Array.isArray(checks) && checks.length > 0 && checks.every(check =>
    typeof check.name === "string" && check.name.length > 0 && check.pass === true), "公开安装验收记录缺失或失败");
  const names = new Set(checks.map(check => check.name));
  requireRelease(names.size === checks.length && requiredChecks.every(name => names.has(name)),
    "公开安装验收缺少 CLI、MCP 或 Docker 门禁");
  return checks.map(({ name, pass }) => ({ name, pass }));
}

export function checkPackageEvidence(ctx, evidence) {
  exactlyKeys(evidence, ctx.packages.map(pkg => pkg.name), "公开 npm 包验收记录");
  const result = {};
  for (const spec of ctx.packages) {
    const claim = evidence[spec.name];
    requireRelease(claim?.name === spec.name && claim.version === spec.version && claim.archive === spec.archive &&
      sha256.test(claim.sha256) && integrityPattern.test(claim.integrity), `${spec.name} npm 包验收记录无效`);
    result[spec.name] = { ...spec, sha256: claim.sha256, integrity: claim.integrity };
  }
  return result;
}

export async function checkPackageFile(path, claim) {
  requireRelease(await fileHash(path) === claim.sha256 &&
    `sha512-${await fileHash(path, "sha512", "base64")}` === claim.integrity, `${claim.name} 归档 SHA256 或 npm integrity 不一致`);
}

async function comparePackage(ctx, spec, published, localDir) {
  await mkdir(localDir, { recursive: true });
  await ctx.run("npm", ["pack", `./packages/${spec.name}`, "--pack-destination", localDir, "--registry", npmRegistry],
    { operation: `打包本地 ${spec.name}` });
  const source = join(localDir, spec.archive);
  const comparer = join(ctx.root, "scripts", "release", "compare-npm-tarballs.py");
  await ctx.run("python3", [comparer, source, published], { operation: `比较 npm ${spec.name} 与当前提交的归档文件`, diagnostics: true });
}

async function downloadPackage(ctx, spec, destination, privateDir) {
  const metadata = await ctx.request(`${npmRegistry}/${spec.name}/${spec.version}`);
  requireRelease(metadata.ok, `npm ${spec.name}@${spec.version} 查询失败（HTTP ${metadata.status}）`);
  const { name, version, dist } = await metadata.json();
  const tarball = `${npmRegistry}/${spec.name}/-/${spec.archive}`;
  requireRelease(name === spec.name && version === spec.version && dist?.tarball === tarball &&
    integrityPattern.test(dist.integrity), `${spec.name} 的 npm 版本或 tarball 元数据无效`);
  const response = await ctx.request(tarball);
  requireRelease(response.ok && response.body, `npm ${spec.name} 下载失败（HTTP ${response.status}）`);
  await pipeline(Readable.fromWeb(response.body), createWriteStream(destination, { flags: "wx" }));
  const integrity = `sha512-${await fileHash(destination, "sha512", "base64")}`;
  requireRelease(integrity === dist.integrity, `npm ${spec.name} 归档 integrity 不一致`);
  await comparePackage(ctx, spec, destination, join(privateDir, "npm-local"));
  return { ...spec, integrity, sha256: await fileHash(destination) };
}

export async function publicAcceptance(ctx) {
  const arch = requireArchitecture(ctx);
  requireRelease(process.platform === "linux" && ({ x64: "amd64", arm64: "arm64" })[process.arch] === arch,
    `公开安装验收需要原生 Linux ${arch} runner`);
  const privateRoot = ctx.env.RUNNER_TEMP;
  requireRelease(privateRoot?.startsWith("/") && privateRoot !== ctx.dir &&
    !privateRoot.startsWith(ctx.dir + "/"), "RUNNER_TEMP 必须在发布产物目录之外");
  const candidates = await readCandidates(ctx);

  const privateDir = await mkdtemp(join(privateRoot, "feronavi-public-acceptance-"));
  const dockerConfig = join(privateDir, "docker-config");
  await mkdir(dockerConfig, { mode: 0o700 });
  requireRelease((await readdir(dockerConfig)).length === 0, "匿名验收的 DOCKER_CONFIG 必须为空");
  const env = { DOCKER_CONFIG: dockerConfig, npm_config_registry: npmRegistry, RUN_CODEX_AGENT: "0" };
  try {
    const remote = registry(ctx, { anonymous: true });
    await checkRegistryCandidates(ctx, remote, candidates);
    const images = {};
    const refs = {};
    for (const [component, image] of Object.entries(ctx.images)) {
      const claim = candidates.images[component];
      const platformDigest = claim.platforms[arch];
      const ref = `${image.name}@${platformDigest}`;
      await ctx.run("docker", ["pull", "--platform", `linux/${arch}`, ref], {
        env, timeout: 1_200_000, operation: `匿名拉取 ${ref}`,
      });
      const inspectCtx = { ...ctx, run: (command, args) => ctx.run(command, args, { env }) };
      const imageId = await inspectImage(inspectCtx, ref, arch, component, claim.imageIds[arch]);
      images[component] = { digest: claim.digest, platformDigest, imageId };
      refs[component] = ref;
    }

    const packageDir = join(ctx.dir, "public-packages");
    await mkdir(dirname(packageDir), { recursive: true });
    await mkdir(packageDir);
    const packages = {};
    for (const spec of ctx.packages) {
      packages[spec.name] = await downloadPackage(ctx, spec, join(packageDir, spec.archive), privateDir);
    }
    const reportDir = join(privateDir, "deploy");
    const packageSpec = name => `${name}@${packages[name].version}`;
    env.DEPLOY_PLATFORM = `linux/${arch}`;
    env.DEPLOY_IMAGE = refs.application;
    env.DEPLOY_DB_IMAGE = refs.database;
    env.DEPLOY_CACHE_IMAGE = refs.cache;
    env.NPX_DOCKER_OUT = reportDir;
    env.MCP_PACKAGE_SPEC = packageSpec("feronavi-mcp");
    env.CLI_PACKAGE_SPEC = packageSpec("feronavi-cli");
    await ctx.run(process.execPath, [join(ctx.root, "scripts", "accept-published-npx-docker.mjs")], {
      env, timeout: 900_000, operation: "公开 npm CLI/MCP 与三镜像验收",
    });
    const report = await readJson(join(reportDir, "report.json"));
    requireRelease(report.failure === null && report.packageSource === "npm-registry" && report.packageSpec === env.MCP_PACKAGE_SPEC &&
      report.platform === env.DEPLOY_PLATFORM && report.image === env.DEPLOY_IMAGE,
    "公开 npm CLI/MCP 验收失败或与本轮镜像及包不一致");
    const checks = checkReportChecks(report.checks);
    await writeJson(join(ctx.dir, `accepted-${arch}.json`), { ...ctx.identity, arch, images, packages, checks });
  } finally {
    await rm(privateDir, { recursive: true, force: true });
  }
}

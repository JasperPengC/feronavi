import { execFileSync } from "node:child_process";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { isDeepStrictEqual } from "node:util";
import { mergeCandidates, pushArchitecture, readArchitectureManifest } from "./candidates.mjs";
import { architectures, candidateTag, createReleaseContext, repository, requireRelease } from "./context.mjs";
import { preflight, publish } from "./publication.mjs";
import { registry } from "./registry.mjs";

const api = `https://api.github.com/repos/${repository}`;
const upstream = ["release_preflight", "toolchain", "cli (20)", "cli (24)", "quality",
  "构建验收 (amd64)", "构建验收 (arm64)"];
const finalizeJobs = [...upstream, "等待本机候选镜像", "匿名安装复验 (amd64)", "匿名安装复验 (arm64)", "生成发布附件"];
const disallowed = ["GH_TOKEN", "GITHUB_TOKEN", "GH_ENTERPRISE_TOKEN", "GITHUB_ENTERPRISE_TOKEN", "GH_HOST",
  "GHCR_RELEASE_TOKEN", "GHCR_RELEASE_USERNAME", "WEBSITE_RELEASE_TOKEN", "PROFILE_RELEASE_TOKEN"];
const validRunId = /^[1-9][0-9]*$/u;

async function apiResponse(ctx, url) {
  const response = await ctx.request(url, { headers: {
    accept: "application/vnd.github+json",
    authorization: `Bearer ${ctx.env.GH_TOKEN}`,
  } });
  requireRelease(response.ok, `GitHub API ${new URL(url).pathname} 读取失败（HTTP ${response.status}）`);
  return response;
}

async function apiJson(ctx, url) {
  return (await apiResponse(ctx, url)).json();
}

async function readPages(ctx, url, key) {
  const records = [];
  for (let page = 1; ; page++) {
    const response = await apiResponse(ctx, `${url}?per_page=100&page=${page}`);
    const value = await response.json();
    requireRelease(Array.isArray(value[key]), `GitHub API ${key} 列表格式无效`);
    records.push(...value[key]);
    if (!response.headers.get("link")?.includes('rel="next"')) return records;
  }
}

async function requireRemoteTag(ctx) {
  const ref = await apiJson(ctx, `${api}/git/ref/tags/${ctx.tag}`);
  requireRelease(ref.ref === `refs/tags/${ctx.tag}`, "远端标签引用不一致");
  let object = ref.object;
  const visited = new Set();
  while (object?.type === "tag") {
    requireRelease(/^[a-f0-9]{40}$/u.test(object.sha) && !visited.has(object.sha) && visited.size < 8,
      "远端带注释标签格式无效");
    visited.add(object.sha);
    const annotation = await apiJson(ctx, `${api}/git/tags/${object.sha}`);
    requireRelease(annotation.sha === object.sha, "标签对象 SHA 不一致");
    object = annotation.object;
  }
  requireRelease(object?.type === "commit" && object.sha === ctx.identity.commitSha, "远端标签未指向本地提交 SHA");
}

export async function verifyLocalRun(ctx, runId, phase) {
  requireRelease(typeof runId === "string" && validRunId.test(runId) && runId === ctx.identity.runId, "run ID 无效");
  requireRelease(phase === "stage" || phase === "finalize", "运行验证阶段无效");
  const runUrl = `${api}/actions/runs/${runId}`;
  const run = await apiJson(ctx, runUrl);
  requireRelease(String(run.id) === runId, "GitHub run ID 回读不一致");
  requireRelease(run.repository?.full_name === repository && run.head_repository?.full_name === repository &&
    run.path === ".github/workflows/ci.yml", "Actions 仓库或工作流不一致");
  requireRelease(run.run_attempt === 1, "Actions run attempt 必须为 1");
  requireRelease(run.event === "push", "Actions 首次运行必须由 tag push 触发");
  requireRelease(run.head_branch === ctx.tag && run.name === ctx.tag, "Actions 运行标签不一致");
  requireRelease(run.head_sha === ctx.identity.commitSha, "Actions 运行提交 SHA 与本地不一致");
  if (phase === "finalize") {
    requireRelease(run.status === "completed" && run.conclusion === "success", "正式发布要求整个 Actions run 已 completed / success");
  } else {
    requireRelease((run.status === "in_progress" && run.conclusion === null) ||
      (run.status === "completed" && run.conclusion === "success"), "Actions 当前 run 已失败、结束或尚未开始");
  }
  await requireRemoteTag(ctx);
  const jobs = await readPages(ctx, `${runUrl}/attempts/1/jobs`, "jobs");
  for (const expected of phase === "stage" ? upstream : finalizeJobs) {
    // Reusable workflow jobs are reported as '<caller> / <callee>'.
    const matching = jobs.filter(job => job.name?.split(" / ").at(-1) === expected);
    requireRelease(matching.length === 1 && matching[0].status === "completed" && matching[0].conclusion === "success" &&
      String(matching[0].run_id) === runId && matching[0].run_attempt === 1 && matching[0].head_sha === ctx.identity.commitSha,
      `Actions 上游任务 ${expected} 必须唯一且 completed / success`);
  }
  const unsuccessful = jobs.some(job => job.status === "completed" && !["success", "skipped"].includes(job.conclusion));
  requireRelease(!unsuccessful, "Actions 当前 run 含失败任务");
  return run;
}

function localCommand(root, env) {
  return (program, args) => {
    try {
      return execFileSync(program, args, { cwd: root, env, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"], timeout: 60_000 }).trim();
    } catch (error) {
      throw new Error(`${program} ${args[0]} 失败（${error.code ?? error.status ?? "未知状态"}）`, { cause: error });
    }
  };
}

export async function makeLocalReleaseContext({ root = process.cwd(), env = process.env, runId, phase, command, run, http } = {}) {
  requireRelease(env.GITHUB_ACTIONS !== "true", "本机发布仅可使用本机现有 GitHub 登录");
  requireRelease(["preflight", "stage", "finalize"].includes(phase), "未知本机发布阶段");
  requireRelease(phase === "preflight" ? runId === undefined : typeof runId === "string" && validRunId.test(runId), "run ID 无效");
  root = resolve(root);
  const cleanEnv = Object.fromEntries(Object.entries(env).filter(([key]) => !disallowed.includes(key)));
  const shell = command ?? localCommand(root, cleanEnv);
  requireRelease(await shell("git", ["status", "--porcelain=v1", "--untracked-files=all"]) === "", "发布要求干净的工作树");
  const commitSha = await shell("git", ["rev-parse", "HEAD"]);
  const token = await shell("gh", ["auth", "token", "--hostname", "github.com"]);
  requireRelease(typeof token === "string" && /^[a-zA-Z0-9_]+$/u.test(token), "没有可用的现有 GitHub 登录凭据");
  const directory = join(root, ".cache", "local-release", runId ?? "preflight", phase);
  const ctx = await createReleaseContext({
    root, run, http, commitSha, runId: runId ?? "1",
    env: { ...cleanEnv, GH_TOKEN: token, GHCR_RELEASE_TOKEN: token,
      RELEASE_DIR: directory, RELEASE_INPUT_DIR: join(directory, "input") },
  });
  if (phase !== "preflight") {
    const localTagSha = await shell("git", ["rev-parse", "--verify", `refs/tags/${ctx.tag}^{commit}`]);
    requireRelease(commitSha === localTagSha, "本地标签与工作树提交 SHA 不一致");
    ctx.verifiedRun = await verifyLocalRun(ctx, runId, phase);
  }
  const login = await apiJson(ctx, "https://api.github.com/user");
  requireRelease(typeof login.login === "string" && /^[a-z0-9][a-z0-9-]*$/iu.test(login.login), "无法核对当前 GitHub 登录身份");
  ctx.env.GHCR_RELEASE_USERNAME = login.login;
  if (phase === "preflight") {
    const response = await apiResponse(ctx, api);
    const repo = await response.json();
    const scopes = new Set(response.headers.get("x-oauth-scopes")?.split(",").map(value => value.trim()));
    requireRelease(repo.full_name === repository && repo.permissions?.push === true && scopes.has("repo"),
      "现有 GitHub 登录缺少主仓库 Release 写权限");
  }
  return ctx;
}

async function downloadArtifacts(ctx, names) {
  const { runId, commitSha } = ctx.identity;
  const artifacts = await readPages(ctx, `${api}/actions/runs/${runId}/artifacts`, "artifacts");
  for (const name of names) {
    const matching = artifacts.filter(artifact => artifact.name === name);
    const artifact = matching[0];
    requireRelease(matching.length === 1 && artifact.expired === false &&
      String(artifact.workflow_run?.id) === runId && artifact.workflow_run.head_sha === commitSha &&
      artifact.workflow_run.head_branch === ctx.tag && artifact.workflow_run.repository_id === ctx.verifiedRun.repository.id &&
      artifact.workflow_run.head_repository_id === ctx.verifiedRun.head_repository.id,
    `Actions 产物 ${name} 缺失、重名、已过期或运行身份不一致`);
  }
  await mkdir(ctx.dir, { recursive: true });
  await mkdir(ctx.input);
  await ctx.run("gh", ["run", "download", runId, "--repo", repository, "--dir", ctx.input,
    ...names.flatMap(name => ["--name", name])], {
    env: { GH_TOKEN: ctx.env.GH_TOKEN, GH_PROMPT_DISABLED: "1" }, timeout: 1_200_000, operation: "下载已核对运行的 Actions 产物",
  });
}

async function withDockerLogin(ctx, task) {
  const host = (await ctx.run("docker", ["context", "inspect", "--format", "{{.Endpoints.docker.Host}}"])).trim();
  requireRelease(host.startsWith("unix://") || /^npipe:\/\//u.test(host), "现有 Docker context 必须连接本机 Docker Engine");
  const plugin = (await ctx.run("docker", ["info", "--format", '{{range .ClientInfo.Plugins}}{{if eq .Name "buildx"}}{{.Path}}{{end}}{{end}}'])).trim();
  requireRelease(plugin.startsWith("/"), "本机 Docker 缺少 buildx 插件");
  const dir = await mkdtemp(join(tmpdir(), "feronavi-docker-"));
  try {
    // A nonempty auths map prevents discovery of the host credential helper.
    await writeFile(join(dir, "config.json"), JSON.stringify({
      auths: { "unused.invalid": {} }, cliPluginsExtraDirs: [dirname(plugin)],
    }), { mode: 0o600, flag: "wx" });
    const env = { DOCKER_CONFIG: dir, DOCKER_HOST: host, DOCKER_CONTEXT: "" };
    const run = (name, args, options) => ctx.run(name, args, name === "docker"
      ? { ...options, env: { ...options?.env, ...env } } : options);
    await run("docker", ["login", "ghcr.io", "--username", ctx.env.GHCR_RELEASE_USERNAME, "--password-stdin"],
      { stdin: ctx.env.GHCR_RELEASE_TOKEN + "\n", operation: "登录 GHCR（临时 Docker 配置）" });
    return await task({ ...ctx, run });
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

async function stageCandidates(ctx) {
  const archiveNames = architectures.map(arch => `verified-images-${arch}`);
  await downloadArtifacts(ctx, [...archiveNames, ...architectures.map(arch => `verified-record-${arch}`)]);
  const artifacts = {};
  for (const arch of architectures) {
    const directory = join(ctx.input, `verified-images-${arch}`);
    const record = join(ctx.input, `verified-record-${arch}`);
    const originals = await readArchitectureManifest(ctx, record, arch);
    const artifact = await readArchitectureManifest(ctx, directory, arch, { archives: true });
    requireRelease(isDeepStrictEqual(originals, artifact), `${arch} 原镜像与轻量交接清单不一致`);
    artifacts[arch] = { directory, artifact };
  }
  await verifyLocalRun(ctx, ctx.identity.runId, "stage");
  await preflight(ctx);
  const remote = registry(ctx);
  for (const image of Object.values(ctx.images)) {
    for (const arch of [...architectures, undefined]) await remote.requireMissing(image, candidateTag(ctx, image, arch));
  }
  return withDockerLogin(ctx, async authenticated => {
    for (const arch of architectures) {
      const { directory, artifact } = artifacts[arch];
      await pushArchitecture(authenticated, arch, directory, artifact);
    }
    return mergeCandidates({ ...authenticated, input: ctx.dir });
  });
}

async function finalizeRelease(ctx) {
  await downloadArtifacts(ctx, ["candidates", ...architectures.map(arch => `accepted-${arch}`),
    ...architectures.map(arch => `container-os-vulnerabilities-${arch}`), "release-assets"]);
  return publish({
    ...ctx,
    beforePublication: () => verifyLocalRun(ctx, ctx.identity.runId, "finalize"),
    withRegistryLogin: task => withDockerLogin(ctx, task),
  });
}

export async function runLocalRelease(phase, runId, options = {}) {
  const ctx = await makeLocalReleaseContext({ ...options, runId, phase });
  if (phase === "preflight") return preflight(ctx);
  if (phase === "stage") return stageCandidates(ctx);
  return finalizeRelease(ctx);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    const [phase, runId, ...rest] = process.argv.slice(2);
    requireRelease(!rest.length, "用法：node scripts/release/local-release.mjs preflight|stage <runId>|finalize <runId>");
    await runLocalRelease(phase, runId);
    console.log(`本机发布步骤 ${phase} 完成`);
  } catch (error) {
    console.error(error.message);
    process.exitCode = 1;
  }
}

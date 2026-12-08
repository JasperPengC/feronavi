// @vitest-environment node
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";

const repository = "JasperPengC/feronavi";
const runId = "987654321";
const commitSha = "a".repeat(40);
const tag = "v0.5.0";
const roots: string[] = [];
afterEach(async () => { await Promise.all(roots.splice(0).map(root => rm(root, { recursive: true, force: true }))); });
const upstream = ["release_preflight", "toolchain", "cli (20)", "cli (24)", "quality", "构建验收 (amd64)", "构建验收 (arm64)"];

function fixture() {
  const identity = { commitSha, runId };
  const env = { GH_TOKEN: "test-credential" };
  const state = {
    run: { id: Number(runId), name: tag, path: ".github/workflows/ci.yml", head_branch: tag,
      head_sha: commitSha, run_attempt: 1, event: "push", repository: { full_name: repository, id: 42 },
      head_repository: { full_name: repository, id: 42 }, status: "in_progress", conclusion: null as string | null },
    jobs: upstream.map(name => ({ name, run_id: Number(runId), run_attempt: 1, head_sha: commitSha, status: "completed", conclusion: "success" })),
  };
  const request = vi.fn(async (url: string) => {
    const path = new URL(url).pathname;
    if (path.endsWith("/attempts/1/jobs")) return Response.json({ jobs: state.jobs });
    if (path.endsWith("/actions/runs/" + runId)) return Response.json(state.run);
    if (path.endsWith("/git/ref/tags/" + tag)) return Response.json({ ref: "refs/tags/" + tag, object: { type: "commit", sha: commitSha } });
    return new Response(null, { status: 404 });
  });
  return { identity, env, request, tag, state };
}

async function verify(context: ReturnType<typeof fixture>, phase: string) {
  const path = "../scripts/release/local-release.mjs";
  const { verifyLocalRun } = await import(path);
  return verifyLocalRun(context, runId, phase);
}

describe("本机交接核对同一轮 Actions", () => {
  it.each([
    ["id", 21212, /run ID/], ["head_sha", "b".repeat(40), /提交/],
    ["head_branch", "v0.4.1", /标签/], ["run_attempt", 2, /attempt/],
    ["event", "workflow_dispatch", /push/],
  ] as const)("拒绝错误的运行身份 %s", async (key, value, error) => {
    const context = fixture();
    Object.assign(context.state.run, { [key]: value });
    await expect(verify(context, "stage")).rejects.toThrow(error);
    expect(context.request.mock.calls.some(([url]) => url.endsWith("/jobs"))).toBe(false);
  });

  it("上游失败时拒绝交接", async () => {
    const context = fixture();
    context.state.jobs[5].conclusion = "failure";
    await expect(verify(context, "stage")).rejects.toThrow(/构建验收.*success/);
  });

  it("上游失败时本机入口连产物下载和 Docker 登录都不会执行", async () => {
    const context = fixture();
    context.state.jobs[5].conclusion = "failure";
    const root = await mkdtemp(join(tmpdir(), "feronavi-local-gate-"));
    roots.push(root);
    await writeFile(join(root, "package.json"), JSON.stringify({ version: "0.5.0" }));
    await writeFile(join(root, "compose.yaml"), [
      "image: ghcr.io/${FERONAVI_GH_OWNER:-feronavi}/feronavi-app:${FERONAVI_VERSION:-0.5.0}",
      "image: ghcr.io/${FERONAVI_GH_OWNER:-feronavi}/feronavi-db:${FERONAVI_DB_VERSION:-16-0.2.2}",
      "image: ghcr.io/${FERONAVI_GH_OWNER:-feronavi}/feronavi-cache:${FERONAVI_CACHE_VERSION:-8-0.1.1}",
    ].join("\n"));
    for (const name of ["feronavi-cli", "feronavi-mcp"]) {
      const dir = join(root, "packages", name);
      await mkdir(dir, { recursive: true });
      await writeFile(join(dir, "package.json"), JSON.stringify({ name, version: "0.1.0" }));
    }
    const command = vi.fn(async (program: string, args: string[]) => {
      if (program === "git" && args[0] === "status") return "";
      if (program === "git" && args[0] === "rev-parse") return commitSha;
      if (program === "gh" && args[0] === "auth") return "test_login_token";
      throw new Error("不应运行任何远端写操作");
    });
    const run = vi.fn();
    const path = "../scripts/release/local-release.mjs";
    const { runLocalRelease } = await import(path);
    await expect(runLocalRelease("stage", runId, { root, env: {}, command, run, http: context.request })).rejects.toThrow(/构建验收.*success/);
    expect(run).not.toHaveBeenCalled();
  });

  it("上游成功时允许等待中的标签运行交接候选", async () => {
    const context = fixture();
    await expect(verify(context, "stage")).resolves.toMatchObject({ id: Number(runId) });
  });

  it("整轮执行中拒绝正式发布", async () => {
    const context = fixture();
    await expect(verify(context, "finalize")).rejects.toThrow(/completed.*success/);
  });

  it("整轮成功时接受同一运行的可复用工作流门禁", async () => {
    const context = fixture();
    context.state.run.status = "completed";
    context.state.run.conclusion = "success";
    for (const name of ["等待本机候选镜像", "匿名安装复验 (amd64)", "匿名安装复验 (arm64)", "生成发布附件"]) {
      context.state.jobs.push({ ...context.state.jobs[0], name: "release / " + name });
    }
    await expect(verify(context, "finalize")).resolves.toMatchObject({ id: Number(runId) });
  });
});

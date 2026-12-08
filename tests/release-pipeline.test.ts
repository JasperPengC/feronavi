// @vitest-environment node
import { createHash } from "node:crypto";
import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";

const version = "0.5.0";
const components = {
  application: ["feronavi-app", version],
  database: ["feronavi-db", "16-0.2.2"],
  cache: ["feronavi-cache", "8-0.1.1"],
} as const;
const commitSha = "a".repeat(40);
const identity = { schema: 1, commitSha, version, runId: "1234", attempt: 1 };
const digest = (value: string | Buffer) => "sha256:" + createHash("sha256").update(value).digest("hex");
const archs = ["amd64", "arm64"] as const;
const forImages = (create: (component: string, name: string, version: string) => unknown) =>
  Object.fromEntries(Object.entries(components).map(([component, [name, tag]]) => [component, create(component, name, tag)]));
const imageId = (component: string, arch: string) => digest(component + arch + "image");
const childDigest = (component: string, arch: string) => digest(component + arch + "manifest");
const repository = "JasperPengC/feronavi";
const indexType = "application/vnd.oci.image.index.v1+json";
const manifestType = "application/vnd.oci.image.manifest.v1+json";
const expectedFiles = ["CHANGELOG.md", "CLI.en.md", "CLI.md", "CODE_MODE.md", "UPGRADING.md", "compose.yaml", ".env.example"];
const roots: string[] = [];
afterEach(async () => { await Promise.all(roots.splice(0).map(root => rm(root, { recursive: true, force: true }))); });

async function fixture() {
  const root = await mkdtemp(join(tmpdir(), "feronavi-release-"));
  roots.push(root);
  const output = join(root, "out");
  const input = join(root, "in");
  const env = {
    GITHUB_ACTIONS: "true", GITHUB_EVENT_NAME: "push", GITHUB_SHA: commitSha, GITHUB_REPOSITORY: repository,
    GITHUB_REF: "refs/tags/v0.5.0", GITHUB_REF_TYPE: "tag", GITHUB_RUN_ID: "1234", GITHUB_RUN_ATTEMPT: "1",
    GITHUB_ACTOR: "release-user", GHCR_RELEASE_TOKEN: "registry-token", GH_TOKEN: "github-token",
    RELEASE_DIR: output, RELEASE_INPUT_DIR: input, CANDIDATE_ARCH: "amd64",
  };
  await Promise.all([mkdir(output), mkdir(input), ...["cli", "mcp"].map(name => mkdir(join(root, "packages", "feronavi-" + name), { recursive: true }))]);
  await Promise.all([
    writeFile(join(root, "package.json"), JSON.stringify({ version })),
    writeFile(join(root, "compose.yaml"), [
      "    image: ghcr.io/${FERONAVI_GH_OWNER:-feronavi}/feronavi-app:${FERONAVI_VERSION:-0.5.0}",
      "    image: ghcr.io/${FERONAVI_GH_OWNER:-feronavi}/feronavi-db:${FERONAVI_DB_VERSION:-16-0.2.2}",
      "    image: ghcr.io/${FERONAVI_GH_OWNER:-feronavi}/feronavi-cache:${FERONAVI_CACHE_VERSION:-8-0.1.1}",
    ].join("\n")),
    ...["cli", "mcp"].map(name => writeFile(join(root, "packages", "feronavi-" + name, "package.json"),
      JSON.stringify({ name: "feronavi-" + name, version: name === "cli" ? "0.1.0" : "0.2.0" }))),
  ]);
  const run = vi.fn(async (..._command: unknown[]): Promise<string> => { throw new Error("命令未预期运行"); });
  const http = vi.fn(async (..._request: unknown[]): Promise<Response> => { throw new Error("请求未预期运行"); });
  // Dynamic import allows observing the test failure before the new entry point exists.
  const modulePath = "../scripts/release/pipeline.mjs";
  const { runReleaseCommand } = await import(modulePath);
  const modules = await Promise.all(["context", "candidates", "publication"]
    .map(name => import("../scripts/release/" + name + ".mjs")));
  const [releaseContext, candidates, publication] = modules;
  const execute = async (command: string) => {
    const options = { root, env, run, http };
    if (!["push-arch", "merge-candidates", "publish"].includes(command)) return runReleaseCommand(command, options);
    const ctx = await releaseContext.makeContext(options);
    if (command === "push-arch") return candidates.pushArchitecture(ctx);
    if (command === "merge-candidates") return candidates.mergeCandidates(ctx);
    return publication.publish(ctx);
  };
  return { root, output, input, env, run, http, execute };
}

describe("Actions 发布门禁", () => {
  it("不允许重跑的标签任务写入 GHCR", async () => {
    const context = await fixture();
    context.env.GITHUB_RUN_ATTEMPT = "2";
    await expect(context.execute("push-arch")).rejects.toThrow(/attempt/i);
    expect(context.run).not.toHaveBeenCalled();
    expect(context.http).not.toHaveBeenCalled();
  });

  it("镜像归档提交不符时不导入或推送", async () => {
    const context = await fixture();
    await writeFile(join(context.output, "manifest.json"), JSON.stringify({ ...identity, commitSha: "b".repeat(40), arch: "amd64" }));
    await expect(context.execute("push-arch")).rejects.toThrow(/commitSha/);
    expect(context.run).not.toHaveBeenCalled();
    expect(context.http).not.toHaveBeenCalled();
  });

  it("压缩归档摘要不符时不导入或推送", async () => {
    const context = await fixture();
    const images = forImages((component, name, imageVersion) => ({
      localTag: name + ":ci", imageId: imageId(component, "amd64"), architecture: "amd64",
      version: imageVersion, archive: component + ".tar.gz", sha256: digest(component).slice(7),
    }));
    await writeFile(join(context.output, "manifest.json"), JSON.stringify({ ...identity, arch: "amd64", images }));
    await Promise.all(Object.keys(images).map(component => writeFile(join(context.output, component + ".tar.gz"), "altered")));
    await expect(context.execute("push-arch")).rejects.toThrow(/sha256/i);
    expect(context.run).not.toHaveBeenCalled();
    expect(context.http).not.toHaveBeenCalled();
  });

  it.each([{ archList: [] }, { archList: ["amd64", "amd64"] }, { archList: ["amd64"] }])("合并前拒绝缺失或重复平台 $archList", async ({ archList }) => {
    const context = await fixture();
    for (const [index, arch] of archList.entries()) {
      const directory = join(context.input, String(index));
      await mkdir(directory);
      const images = forImages((component, name, imageVersion) => ({
        name: "ghcr.io/feronavi/" + name, ref: "ghcr.io/feronavi/" + name + ":rc-" + imageVersion + "-1234-1-" + arch,
        digest: childDigest(component, arch), imageId: imageId(component, arch), architecture: arch,
      }));
      await writeFile(join(directory, "pushed-" + arch + ".json"), JSON.stringify({ ...identity, arch, images }));
    }
    await expect(context.execute("merge-candidates")).rejects.toThrow(/平台|架构/);
    expect(context.run).not.toHaveBeenCalled();
  });

  it.each([401, 503])("检查注册表缺失时拒绝 HTTP %i", async status => {
    const context = await fixture();
    context.http.mockImplementation(async (url) => {
      if (String(url).startsWith("https://api.github.com/")) {
        return String(url).includes("/tags/") ? new Response(null, { status: 404 }) : Response.json([]);
      }
      if (String(url).startsWith("https://ghcr.io/token")) return Response.json({ token: "opaque-scope-test" });
      return new Response(null, { status });
    });
    await expect(context.execute("preflight")).rejects.toThrow(new RegExp("HTTP " + status));
    expect(context.run).not.toHaveBeenCalled();
  });

  it("已有固定镜像标签会阻断预检", async () => {
    const context = await fixture();
    context.http.mockImplementation(async (url) => {
      if (String(url).startsWith("https://api.github.com/")) {
        return String(url).includes("/tags/") ? new Response(null, { status: 404 }) : Response.json([]);
      }
      if (String(url).startsWith("https://ghcr.io/token")) return Response.json({ token: "opaque-scope-test" });
      const raw = JSON.stringify({ schemaVersion: 2, mediaType: manifestType, config: { digest: imageId("application", "amd64") }, layers: [] });
      return new Response(raw, { headers: { "docker-content-digest": digest(raw), "content-type": manifestType } });
    });
    await expect(context.execute("preflight")).rejects.toThrow(/标签已存在/);
    expect(context.run).not.toHaveBeenCalled();
  });

  it("Actions 入口禁止调用本机 GHCR 写入命令", async () => {
    const context = await fixture();
    const modulePath = "../scripts/release/pipeline.mjs";
    const { runReleaseCommand } = await import(modulePath);
    await expect(runReleaseCommand("push-arch", context)).rejects.toThrow(/未知发布命令/);
    expect(context.run).not.toHaveBeenCalled();
  });

  it("发布阶段拒绝失败的 CLI 验收记录", async () => {
    const context = await fixture();
    const images = forImages((component, name, imageVersion) => ({
      ref: "ghcr.io/feronavi/" + name + ":rc-" + imageVersion + "-1234-1",
      digest: digest(component + "index"),
      platforms: Object.fromEntries(archs.map(arch => [arch, childDigest(component, arch)])),
      imageIds: Object.fromEntries(archs.map(arch => [arch, imageId(component, arch)])),
    }));
    await writeFile(join(context.input, "candidates.json"), JSON.stringify({ ...identity, images }));
    await writeFile(join(context.input, "accepted-amd64.json"),
      JSON.stringify({ ...identity, arch: "amd64", checks: [{ name: "CLI identity", pass: false }] }));
    await writeFile(join(context.input, "accepted-arm64.json"),
      JSON.stringify({ ...identity, arch: "arm64", checks: [{ name: "CLI identity", pass: true }] }));
    await expect(context.execute("publish")).rejects.toThrow(/验收.*失败/);
    expect(context.run).not.toHaveBeenCalled();
    expect(context.http).not.toHaveBeenCalled();
  });

  it("附件构建器只产出明确准许的文件", async () => {
    const context = await fixture();
    await Promise.all(expectedFiles.filter(name => name !== "compose.yaml").map(name => writeFile(join(context.root, name), name)));
    await writeFile(join(context.root, ".env"), "SECRET=private");
    await writeFile(join(context.root, "private.log"), "private log");
    const packageDir = join(context.input, "packages");
    await mkdir(packageDir);
    const specs = [{ name: "feronavi-cli", version: "0.1.0" }, { name: "feronavi-mcp", version: "0.2.0" }];
    const packages = await Promise.all(specs.map(async spec => {
      const archive = spec.name + "-" + spec.version + ".tgz";
      await writeFile(join(packageDir, archive), archive);
      return { ...spec, archive, sha256: digest(archive).slice(7), integrity: "sha512-" + createHash("sha512").update(archive).digest("base64") };
    }));
    await writeFile(join(packageDir, "private.tgz"), "private");
    context.run.mockImplementation(async (_program, rawArgs) => {
      const args = rawArgs as string[];
      if (args[0].endsWith("package-source.mjs")) {
        await writeFile(args[1], "source");
        await writeFile(args[1] + ".manifest.json", "{}");
      } else if (args[0].endsWith("package-installer.mjs")) {
        const dir = args[args.indexOf("--output") + 1];
        const archive = join(dir, "feronavi-installer-0.5.0.tar.gz");
        await mkdir(dir, { recursive: true });
        await writeFile(archive, "installer");
        await writeFile(archive + ".sha256", "checksum");
        await writeFile(join(dir, ".secret"), "private");
      }
      return "";
    });
    const modulePath = "../scripts/release/publication.mjs";
    const { prepareAssets } = await import(modulePath);
    const assets = await prepareAssets({
      root: context.root, dir: context.output, version, run: context.run,
    }, { ...identity, images: {}, acceptance: [] }, packages.map(pkg => ({ ...pkg, path: join(packageDir, pkg.archive) })));
    const names = ["feronavi-source-0.5.0.tar.gz.manifest.json", "CHANGELOG.md", "CLI.en.md", "CLI.md", "CODE_MODE.md", "UPGRADING.md", "compose.yaml", "env.example",
      "feronavi-source-0.5.0.tar.gz", "feronavi-installer-0.5.0.tar.gz", "feronavi-installer-0.5.0.tar.gz.sha256",
      ...packages.map(pkg => pkg.archive), "RELEASE_MANIFEST.json", "SHA256SUMS"];
    expect(assets.map((asset: { name: string }) => asset.name).sort()).toEqual(names.sort());
    expect((await readdir(join(context.output, "assets"))).sort()).toEqual(names.sort());
    const checksums = await readFile(join(context.output, "assets", "SHA256SUMS"), "utf8");
    expect(checksums).toContain(digest("installer").slice(7) + "  feronavi-installer-0.5.0.tar.gz");
    expect(checksums).not.toContain("private");
  });
});


function registryDescriptor(raw: string, mediaType: string) {
  return new Response(raw, { headers: { "docker-content-digest": digest(raw), "content-type": mediaType } });
}

async function publicationFixture(problem?: "missing" | "hash" | "image") {
  const context = await fixture();
  const checks = [
    "Docker 应用镜像使用非 root 用户", "Docker 初始化完成", "本轮 Docker 容器已清理",
    ...["app", "worker", "db", "cache"].map(service => service + " 镜像架构与目标一致"),
    "CLI 公开包连接候选镜像并复核身份", "CLI 项目白名单仅返回本次项目",
    "CLI 准备完整写入计划", "CLI 准备计划不提前写入业务数据",
    "发布后的 npx 包启动并完成 MCP 初始化", "发布后的 npx 包发现完整 MCP 工具契约",
    "发布后的 npx 包写入 Docker 业务数据", "Docker REST 可复读 npx 写入",
  ].map(name => ({ name, pass: true }));
  const registryImages = new Map<string, { raw: string; mediaType: string }>();
  const images: Record<string, { ref: string; digest: string; platforms: Record<string, string>; imageIds: Record<string, string> }> = {};
  for (const [component, [name, tag]] of Object.entries(components)) {
    const platforms: Record<string, string> = {};
    const imageIds: Record<string, string> = {};
    for (const arch of archs) {
      const id = imageId(component, arch);
      const raw = JSON.stringify({ schemaVersion: 2, mediaType: manifestType, config: { digest: id }, layers: [] });
      platforms[arch] = digest(raw);
      imageIds[arch] = id;
      registryImages.set(name + "/" + digest(raw), { raw, mediaType: manifestType });
    }
    const raw = JSON.stringify({ schemaVersion: 2, mediaType: indexType, manifests: archs.map(arch => ({
      mediaType: manifestType, digest: platforms[arch], platform: { os: "linux", architecture: arch },
    })) });
    registryImages.set(name + "/" + digest(raw), { raw, mediaType: indexType });
    images[component] = { ref: "ghcr.io/feronavi/" + name + ":rc-" + tag + "-1234-1", digest: digest(raw), platforms, imageIds };
  }
  const security = {};
  for (const arch of archs) {
    const directory = join(context.input, "container-os-vulnerabilities-" + arch);
    await mkdir(directory);
    const reports: Record<string, { imageId: string; sha256: string }> = {};
    const summaryReports = [];
    for (const [component, candidate] of Object.entries(images)) {
      const id = problem === "image" && arch === "amd64" && component === "application"
        ? digest("wrong image") : candidate.imageIds[arch];
      const os = { Family: "alpine", Name: "3.24" };
      const value = JSON.stringify({
        SchemaVersion: 2, ArtifactType: "container_image", ArtifactName: component + ".tar",
        Metadata: { ImageID: id, OS: os },
        Results: [{ Target: component + ".tar", Class: "os-pkgs", Type: "alpine" }],
      });
      const filename = join(directory, component + ".json");
      if (!(problem === "missing" && arch === "amd64" && component === "application")) {
        await writeFile(filename, value + (problem === "hash" && arch === "amd64" && component === "application" ? " " : ""));
      }
      reports[component] = { imageId: id, sha256: digest(value).slice(7) };
      summaryReports.push({ path: component + ".json", image: component + ".tar", os, total: 0,
        bySeverity: { UNKNOWN: 0, LOW: 0, MEDIUM: 0, HIGH: 0, CRITICAL: 0 },
        unfixed: 0, unfixedHighCritical: 0, blocking: 0, blockingVulnerabilities: [] });
    }
    const summary = JSON.stringify({ policy: "all-high-critical", total: 0, blocking: 0,
      unfixed: 0, unfixedHighCritical: 0, reports: summaryReports, errors: [],
      conclusion: "允许：未发现HIGH/CRITICAL；报告仍可能包含其他级别漏洞。" });
    await writeFile(join(directory, "summary.json"), summary);
    Object.assign(security, { [arch]: { images: reports, summary: { sha256: digest(summary).slice(7) } } });
  }
  await writeFile(join(context.input, "candidates.json"), JSON.stringify({ ...identity, images, security }));
  for (const arch of archs) {
    const path = join(context.input, "accepted-" + arch);
    await mkdir(join(path, "public-packages"), { recursive: true });
    const packages: Record<string, unknown> = {};
    for (const [name, pkgVersion] of [["feronavi-cli", "0.1.0"], ["feronavi-mcp", "0.2.0"]]) {
      const archive = name + "-" + pkgVersion + ".tgz";
      await writeFile(join(path, "public-packages", archive), archive);
      packages[name] = {
        name, version: pkgVersion, archive, sha256: digest(archive).slice(7),
        integrity: "sha512-" + createHash("sha512").update(archive).digest("base64"),
      };
    }
    const acceptedImages = Object.fromEntries(Object.entries(images).map(([component, claim]) => [
      component, { digest: claim.digest, platformDigest: claim.platforms[arch], imageId: claim.imageIds[arch] },
    ]));
    await writeFile(join(path, "accepted-" + arch + ".json"), JSON.stringify({ ...identity, arch, checks, images: acceptedImages, packages }));
  }
  await mkdir(join(context.root, "scripts", "release"), { recursive: true });
  await Promise.all([
    writeFile(join(context.root, "scripts", "release", "notes.md"), "Release notes"),
    ...expectedFiles.filter(name => name !== "compose.yaml").map(name => writeFile(join(context.root, name), name)),
  ]);
  const state = { draft: false, published: false, latest: false, badPublicAsset: false, badUpload: false };
  const writes: string[] = [];
  const uploaded = new Map<string, { data: Buffer; state: string; name: string; size: number; digest: string }>();
  const apiRelease = () => ({ id: 133, tag_name: "v0.5.0", draft: !state.published,
    html_url: "https://github.com/" + repository + "/releases/tag/" + (state.published ? "v0.5.0" : "untagged-id") });

  context.run.mockImplementation(async (program, argument) => {
    const args = argument as string[];
    if (program === "docker") {
      const target = args[args.indexOf("--tag") + 1];
      const [name, tag] = target.split("/").at(-1)!.split(":");
      const requested = args.at(-1)!.split("@")[1];
      const item = registryImages.get(name + "/" + requested);
      if (!item) throw new Error("镜像源不在模拟注册表");
      registryImages.set(name + "/" + tag, item);
      writes.push(target);
    } else if (program === "gh") {
      if (args[1] === "create") {
        expect(args).toEqual(expect.arrayContaining(["--draft", "--verify-tag", "--latest=false"]));
        state.draft = true;
        writes.push("draft");
      } else if (args.includes("--draft=false")) {
        state.published = true;
        writes.push("release");
      } else if (args.includes("--latest")) {
        state.latest = true;
        writes.push("release latest");
      }
    } else if (args[0].endsWith("package-source.mjs")) {
      await writeFile(args[1], "source");
      await writeFile(args[1] + ".manifest.json", "{}");
    } else if (args[0].endsWith("package-installer.mjs")) {
      const dir = args[args.indexOf("--output") + 1];
      const archive = join(dir, "feronavi-installer-0.5.0.tar.gz");
      await mkdir(dir, { recursive: true });
      await writeFile(archive, "installer");
      await writeFile(archive + ".sha256", "checksum");
    } else throw new Error("意外发布命令");
    return "";
  });
  context.http.mockImplementation(async (input, options) => {
    const url = new URL(String(input));
    if (url.host === "ghcr.io") {
      if (url.pathname === "/token") return Response.json({ token: "opaque-scope-test" });
      const parts = url.pathname.split("/");
      const manifest = registryImages.get(parts[3] + "/" + parts[5]);
      return manifest ? registryDescriptor(manifest.raw, manifest.mediaType)
        : Response.json({ errors: [{ code: "MANIFEST_UNKNOWN" }] }, { status: 404 });
    }
    if (url.host === "api.github.com") {
      if (url.pathname.endsWith("/assets")) return Response.json([...uploaded.values()]);
      if (url.pathname.endsWith("/releases")) return Response.json(state.draft ? [apiRelease()] : []);
      if (state.published && (!url.pathname.endsWith("/latest") || state.latest)) return Response.json(apiRelease());
      return new Response(null, { status: 404 });
    }
    if (url.host === "uploads.github.com") {
      expect((options as { method: string }).method).toBe("POST");
      const name = url.searchParams.get("name")!;
      writes.push("upload " + name);
      const chunks = [];
      for await (const chunk of (options as { body: AsyncIterable<Buffer> }).body) chunks.push(chunk);
      if (state.badUpload) return new Response(null, { status: 502 });
      const data = Buffer.concat(chunks);
      const entry = { data, name, state: "uploaded", size: data.length, digest: digest(data) };
      uploaded.set(name, entry);
      return Response.json(entry, { status: 201 });
    }
    if (url.host === "github.com") {
      expect((options as { headers?: unknown }).headers).toBeUndefined();
      const name = url.pathname.split("/").at(-1)!;
      writes.push("verify " + name);
      if (state.badPublicAsset) return new Response("bytes differ");
      return new Response(new Uint8Array(uploaded.get(name)!.data));
    }
    throw new Error("意外发布请求");
  });
  const modulePath = "../scripts/release/pipeline.mjs";
  const { runReleaseCommand } = await import(modulePath);
  const prepare = async () => {
    const assetOutput = join(context.input, "release-assets");
    await runReleaseCommand("prepare-assets", { ...context, env: { ...context.env, RELEASE_DIR: assetOutput } });
    context.run.mockClear();
  };
  return { ...context, state, writes, uploaded, prepare };
}

describe("公开发布顺序", () => {
  it.each(["missing", "hash", "image"] as const)("拒绝有误的 OS 扫描交接 %s", async problem => {
    const context = await publicationFixture(problem);
    await expect(context.execute("publish")).rejects.toThrow(/OS 扫描/);
    expect(context.run).not.toHaveBeenCalled();
    expect(context.http).not.toHaveBeenCalled();
  });

  it("先验证每个公开附件字节，再切换镜像和 Release 的 latest", async () => {
    const context = await publicationFixture();
    await context.prepare();
    await context.execute("publish");
    const publication = JSON.parse(await readFile(join(context.output, "publication.json"), "utf8"));
    expect(context.writes.slice(0, 4)).toEqual([
      "ghcr.io/feronavi/feronavi-app:0.5.0", "ghcr.io/feronavi/feronavi-db:16-0.2.2",
      "ghcr.io/feronavi/feronavi-cache:8-0.1.1", "draft",
    ]);
    expect(context.writes.filter(action => action.startsWith("verify "))).toHaveLength(publication.assets.length);
    expect(context.writes.slice(-2)).toEqual(["ghcr.io/feronavi/feronavi-app:latest", "release latest"]);
    expect(publication.latest.digest).toBe(publication.images.application.digest);
    expect(publication.release.tag).toBe("v0.5.0");
    expect(context.run.mock.calls.some(([, args]) => (args as string[]).some(arg => arg.includes("package-source.mjs") || arg.includes("package-installer.mjs")))).toBe(false);
    expect(context.uploaded.has("feronavi-source-0.5.0.tar.gz.manifest.json")).toBe(true);
    const manifest = JSON.parse(context.uploaded.get("RELEASE_MANIFEST.json")!.data.toString());
    for (const arch of archs) {
      const entry = manifest.security[arch].images.application;
      const asset = context.uploaded.get(entry.asset)!;
      expect(entry.imageId).toBe(manifest.images.application.imageIds[arch]);
      expect(entry.sha256).toBe(asset.digest.slice(7));
    }
  });

  it("拒绝被篡改的 Actions 附件且不重新打包", async () => {
    const context = await publicationFixture();
    await context.prepare();
    await writeFile(join(context.input, "release-assets", "assets", "CHANGELOG.md"), "altered");
    await expect(context.execute("publish")).rejects.toThrow(/附件.*(SHA256|大小)/);
    expect(context.run).not.toHaveBeenCalled();
    expect(context.http).not.toHaveBeenCalled();
  });

  it("公开附件下载的字节有误时保留之前的 latest", async () => {
    const context = await publicationFixture();
    await context.prepare();
    context.state.badPublicAsset = true;
    await expect(context.execute("publish")).rejects.toThrow(/匿名下载.*SHA256/);
    expect(context.writes).not.toContain("ghcr.io/feronavi/feronavi-app:latest");
    expect(context.writes).not.toContain("release latest");
  });

  it("单次附件上传返回 502 后保留草稿，不再发送写操作", async () => {
    const context = await publicationFixture();
    await context.prepare();
    context.state.badUpload = true;
    await expect(context.execute("publish")).rejects.toThrow(/HTTP 502/);
    expect(context.writes.filter(action => action.startsWith("upload "))).toHaveLength(1);
    expect(context.writes).not.toContain("release");
  });
});

it("保留失败诊断中已净化的 OS 报告并省略原始环境字段", async () => {
  const root = await mkdtemp(join(tmpdir(), "feronavi-scan-"));
  roots.push(root);
  const input = join(root, "raw");
  const output = join(root, "clean");
  await mkdir(input);
  const marker = "PRIVATE_SCAN_MARKER";
  await writeFile(join(input, "application.json"), JSON.stringify({
    SchemaVersion: 2, ArtifactType: "container_image", ArtifactName: marker,
    Metadata: { ImageID: digest("app"), OS: { Family: "alpine", Name: "3.24", Env: marker },
      ImageConfig: { Config: { Env: [marker] } } },
    Results: [{ Target: marker, Class: "os-pkgs", Type: "alpine", Packages: [{ Secret: marker }],
      Vulnerabilities: [{ VulnerabilityID: "CVE-2020-1234", PkgName: "package", InstalledVersion: "1.0",
        Severity: "HIGH", Custom: { Secret: marker } }] }],
  }));
  await writeFile(join(input, "database.json"), marker);
  const modulePath = "../scripts/release/scan-evidence.mjs";
  const { sanitizeScans } = await import(modulePath);
  expect(await sanitizeScans(input, output)).toBe(false);
  const report = await readFile(join(output, "application.json"), "utf8");
  const summary = await readFile(join(output, "summary.json"), "utf8");
  expect(report + summary).not.toContain(marker);
  expect(JSON.parse(summary)).toMatchObject({ blocking: 1, errors: [
    { path: "database.json", message: "扫描报告格式无效" },
    { path: "cache.json", message: "扫描报告缺失" },
  ] });
});

async function candidateFixture() {
  const context = await fixture();
  const records = new Map<string, Response>();
  for (const arch of archs) {
    const directory = join(context.input, "verified-record-" + arch);
    await mkdir(directory);
    const images = forImages((component, name, imageVersion) => ({
      localTag: name + ":ci", imageId: imageId(component, arch), architecture: arch, version: imageVersion,
      archive: component + ".tar.gz", sha256: digest(component).slice(7),
    }));
    const security = { images: forImages(component => ({ imageId: imageId(component, arch), sha256: digest(component + arch).slice(7) })),
      summary: { sha256: digest("summary-" + arch).slice(7) } };
    await writeFile(join(directory, "manifest.json"), JSON.stringify({ ...identity, arch, images, security }));
  }
  for (const [component, [name, imageVersion]] of Object.entries(components)) {
    const manifests = [];
    for (const arch of archs) {
      const raw = JSON.stringify({ schemaVersion: 2, mediaType: manifestType, config: { digest: imageId(component, arch) }, layers: [] });
      const child = digest(raw);
      records.set(name + "/" + child, registryDescriptor(raw, manifestType));
      manifests.push({ digest: child, mediaType: manifestType, platform: { os: "linux", architecture: arch } });
    }
    const raw = JSON.stringify({ schemaVersion: 2, mediaType: indexType, manifests });
    records.set(name + "/rc-" + imageVersion + "-1234-1", registryDescriptor(raw, indexType));
  }
  let sleeping = false;
  context.http.mockImplementation(async input => {
    const url = new URL(String(input));
    if (url.pathname === "/token") return Response.json({ token: "anonymous" });
    const parts = url.pathname.split("/");
    if (!sleeping && parts[5].startsWith("rc-")) {
      return Response.json({ errors: [{ code: "MANIFEST_UNKNOWN" }] }, { status: 404 });
    }
    return records.get(parts[3] + "/" + parts[5])!.clone();
  });
  const sleep = vi.fn(async (_delay: number) => { sleeping = true; });
  const modulePath = "../scripts/release/candidates.mjs";
  const contextPath = "../scripts/release/context.mjs";
  const { awaitCandidates } = await import(modulePath);
  const { makeContext } = await import(contextPath);
  return { ...context, sleep, records, ready: () => { sleeping = true; }, async awaitCandidates() {
    return awaitCandidates(await makeContext(context), { sleep });
  } };
}

describe("Actions 等待匿名候选交接", () => {
  it("只在候选标签缺失时按 60 秒间隔等待，并保留原镜像 ID 和扫描证据", async () => {
    const context = await candidateFixture();
    await context.awaitCandidates();
    expect(context.sleep).toHaveBeenCalledExactlyOnceWith(60_000);
    const result = JSON.parse(await readFile(join(context.output, "candidates.json"), "utf8"));
    expect(result).toMatchObject(identity);
    for (const arch of archs) {
      expect(result.images.application.imageIds[arch]).toBe(imageId("application", arch));
      expect(result.security[arch].images.application.imageId).toBe(imageId("application", arch));
    }
  });

  it("候选镜像存在但平台摘要错误时立即拒绝", async () => {
    const context = await candidateFixture();
    context.ready();
    const tag = "feronavi-app/rc-0.5.0-1234-1";
    const old = await context.records.get(tag)!.clone().json();
    [old.manifests[0].digest, old.manifests[1].digest] = [old.manifests[1].digest, old.manifests[0].digest];
    context.records.set(tag, registryDescriptor(JSON.stringify(old), indexType));
    await expect(context.awaitCandidates()).rejects.toThrow(/镜像 ID 不一致/);
    expect(context.sleep).not.toHaveBeenCalled();
  });
});

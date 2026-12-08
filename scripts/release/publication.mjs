import { createReadStream } from "node:fs";
import { copyFile, mkdir, readFile, readdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { isDeepStrictEqual } from "node:util";
import {
  architectures, checkIdentity, exactlyKeys, fileHash, measureResponse, ordinaryFile,
  readJson, repository, requireRelease, sha256, writeJson,
} from "./context.mjs";
import { checkPackageEvidence, checkPackageFile, checkReportChecks } from "./acceptance.mjs";
import { platformArtifacts, readCandidates } from "./candidates.mjs";
import { checkRegistryCandidates, createManifest, registry, verifyPlatforms } from "./registry.mjs";
import { publishedScans } from "./scan-evidence.mjs";

const releasesUrl = `https://api.github.com/repos/${repository}/releases`;
const docs = {
  "CHANGELOG.md": "CHANGELOG.md",
  "CLI.md": "CLI.md",
  "CLI.en.md": "CLI.en.md",
  "CODE_MODE.md": "CODE_MODE.md",
  "UPGRADING.md": "UPGRADING.md",
  "compose.yaml": "compose.yaml",
  "env.example": ".env.example",
};

async function githubResponse(ctx, url, options = {}, anonymous = false) {
  requireRelease(anonymous || ctx.env.GH_TOKEN, "缺少 Release 授权");
  const auth = anonymous ? {} : { authorization: `Bearer ${ctx.env.GH_TOKEN}` };
  return ctx.request(url, { ...options, headers: {
    accept: "application/vnd.github+json",
    ...auth,
    ...options.headers,
  } });
}

async function getRelease(ctx, tag = ctx.tag, { allowMissing = false, anonymous = false } = {}) {
  const path = tag === "latest" ? "latest" : `tags/${tag}`;
  const response = await githubResponse(ctx, `${releasesUrl}/${path}`, {}, anonymous);
  if (response.status === 404 && allowMissing) return null;
  requireRelease(response.ok, `GitHub Release ${tag} 读取失败（HTTP ${response.status}）`);
  return response.json();
}

async function listItems(ctx, url) {
  const items = [];
  for (let page = 1; ; page++) {
    const response = await githubResponse(ctx, `${url}?per_page=100&page=${page}`);
    requireRelease(response.ok, `GitHub Release 列表读取失败（HTTP ${response.status}）`);
    const records = await response.json();
    requireRelease(Array.isArray(records), "GitHub Release 列表格式无效");
    items.push(...records);
    if (!response.headers.get("link")?.includes('rel="next"')) return items;
  }
}

async function requireUnpublished(ctx) {
  requireRelease(await getRelease(ctx, ctx.tag, { allowMissing: true }) === null, `GitHub Release 已存在：${ctx.tag}`);
  // The tag endpoint can omit drafts. List through all authenticated release pages.
  requireRelease(!(await listItems(ctx, releasesUrl)).some(release => release.tag_name === ctx.tag),
    `GitHub Release 已存在（含草稿）：${ctx.tag}`);
}

export async function preflight(ctx, { anonymous = false } = {}) {
  if (anonymous) {
    requireRelease(await getRelease(ctx, ctx.tag, { allowMissing: true, anonymous: true }) === null,
      `GitHub Release 已存在：${ctx.tag}`);
  } else {
    await requireUnpublished(ctx);
  }
  const remote = registry(ctx, { anonymous });
  for (const image of Object.values(ctx.images)) {
    if (!anonymous) await remote.requirePush(image);
    await remote.requireMissing(image, image.version);
  }
}

async function acceptanceEvidence(ctx, candidates) {
  const byArch = await platformArtifacts(ctx, "accepted");
  const acceptance = [];
  for (const arch of architectures) {
    const record = byArch[arch];
    const checks = checkReportChecks(record.checks);
    exactlyKeys(record.images, Object.keys(ctx.images), "公开安装验收的镜像");
    const images = {};
    for (const [component, candidate] of Object.entries(candidates.images)) {
      const claim = record.images[component];
      requireRelease(claim?.digest === candidate.digest && claim.platformDigest === candidate.platforms[arch] &&
        claim.imageId === candidate.imageIds[arch], `${arch} 公开安装验收的 ${component} 摘要不一致`);
      images[component] = { digest: claim.digest, platformDigest: claim.platformDigest, imageId: claim.imageId };
    }
    const packages = checkPackageEvidence(ctx, record.packages);
    acceptance.push({ arch, images, packages, checks });
  }

  const packages = [];
  for (const spec of ctx.packages) {
    const first = acceptance[0].packages[spec.name];
    const second = acceptance[1].packages[spec.name];
    requireRelease(first.sha256 === second.sha256 && first.integrity === second.integrity, `${spec.name} 双架构验收的 npm 归档不一致`);
    const paths = architectures.map(arch => join(ctx.input, `accepted-${arch}`, "public-packages", spec.archive));
    for (const path of paths) await checkPackageFile(path, first);
    packages.push({ ...first, path: paths[0] });
  }
  return { acceptance, packages };
}

async function copyOrdinary(source, destination) {
  await ordinaryFile(source);
  await copyFile(source, destination);
}

export async function prepareAssets(ctx, releaseManifest, packages, scans = []) {
  await mkdir(ctx.dir, { recursive: true });
  const stage = join(ctx.dir, "assets");
  await mkdir(stage);
  const names = [];
  for (const [name, source] of Object.entries(docs)) {
    await copyOrdinary(join(ctx.root, source), join(stage, name));
    names.push(name);
  }
  const sourceName = `feronavi-source-${ctx.version}.tar.gz`;
  const work = join(ctx.dir, "packaging");
  await mkdir(work);
  const sourcePath = join(work, sourceName);
  await ctx.run(process.execPath, [join(ctx.root, "scripts", "package-source.mjs"), sourcePath],
    { operation: "打包审核过的源码", diagnostics: true });
  for (const name of [sourceName, sourceName + ".manifest.json"]) {
    await copyOrdinary(join(work, name), join(stage, name));
    names.push(name);
  }
  const installerDir = join(work, "installer");
  await ctx.run(process.execPath, [join(ctx.root, "scripts", "package-installer.mjs"), "--source-directory", ctx.root,
    "--output", installerDir, "--version", ctx.version], { operation: "打包固定版本安装器", diagnostics: true });
  const installer = `feronavi-installer-${ctx.version}.tar.gz`;
  for (const name of [installer, installer + ".sha256"]) {
    await copyOrdinary(join(installerDir, name), join(stage, name));
    names.push(name);
  }
  for (const pkg of packages) {
    requireRelease(/^feronavi-(?:cli|mcp)-(?:\d+\.){2}\d+\.tgz$/u.test(pkg.archive), "npm 公开附件名称无效");
    const path = join(stage, pkg.archive);
    await copyOrdinary(pkg.path, path);
    await checkPackageFile(path, pkg);
    names.push(pkg.archive);
  }

  for (const { name, path, sha256 } of scans) {
    requireRelease(/^container-os-(amd64|arm64)-(application|database|cache|summary)\.json$/u.test(name), "OS 扫描附件名称无效");
    const target = join(stage, name);
    await copyOrdinary(path, target);
    requireRelease(await fileHash(target) === sha256, `OS 扫描附件 ${name} 复制后的 SHA256 不一致`);
    names.push(name);
  }

  await writeJson(join(stage, "RELEASE_MANIFEST.json"), releaseManifest);
  names.push("RELEASE_MANIFEST.json");
  const measureAsset = async name => {
    const path = join(stage, name);
    return { name, path, bytes: (await ordinaryFile(path)).size, sha256: await fileHash(path) };
  };
  const assets = await Promise.all(names.sort().map(measureAsset));
  await writeFile(join(stage, "SHA256SUMS"), assetChecksums(assets), { flag: "wx" });
  assets.push(await measureAsset("SHA256SUMS"));
  return assets;
}

async function releaseCommand(ctx, args, operation) {
  return ctx.run("gh", ["release", ...args, "--repo", repository], {
    env: { GH_TOKEN: ctx.env.GH_TOKEN, GH_PROMPT_DISABLED: "1" }, timeout: 1_200_000, operation,
  });
}

function validateRelease(release, ctx, draft) {
  const url = `https://github.com/${repository}/releases/tag/${ctx.tag}`;
  requireRelease(release?.tag_name === ctx.tag && release.draft === draft && (draft || release.html_url === url) &&
    Number.isSafeInteger(release.id) && release.id > 0, "GitHub Release 回执的状态或身份不一致");
  return { id: release.id, tag: ctx.tag, url };
}

function checkAsset(entry, asset) {
  requireRelease(entry?.name === asset.name && entry.state === "uploaded" &&
    entry.size === asset.bytes && entry.digest === `sha256:${asset.sha256}`,
  `GitHub Release 附件 ${asset.name} 的上传回读不一致`);
}

async function uploadAssets(ctx, release, assets) {
  // Upload directly because gh's asset uploader retries failed writes.
  const uploadUrl = `https://uploads.github.com/repos/${repository}/releases/${release.id}/assets`;
  for (const asset of assets) {
    const response = await githubResponse(ctx, `${uploadUrl}?${new URLSearchParams({ name: asset.name })}`, {
      method: "POST",
      signal: AbortSignal.timeout(300_000),
      headers: { "content-type": "application/octet-stream", "content-length": String(asset.bytes) },
      body: createReadStream(asset.path),
      duplex: "half",
    });
    requireRelease(response.status === 201, `GitHub Release 附件 ${asset.name} 上传失败（HTTP ${response.status}）`);
    checkAsset(await response.json(), asset);
  }
}

async function requireAssetReadback(ctx, release, assets) {
  const remoteAssets = await listItems(ctx, `${releasesUrl}/${release.id}/assets`);
  requireRelease(remoteAssets.length === assets.length, "GitHub Release 上传附件数量与白名单不一致");
  for (const asset of assets) {
    const matches = remoteAssets.filter(entry => entry.name === asset.name);
    requireRelease(matches.length === 1, `GitHub Release 缺少唯一附件 ${asset.name}`);
    checkAsset(matches[0], asset);
  }
}

async function verifyPublicAsset(ctx, asset) {
  const url = `https://github.com/${repository}/releases/download/${ctx.tag}/${asset.name}`;
  const response = await ctx.request(url, { redirect: "follow" });
  requireRelease(response.ok, `匿名下载 ${asset.name} 失败（HTTP ${response.status}）`);
  const downloaded = await measureResponse(response);
  requireRelease(downloaded.bytes === asset.bytes && downloaded.sha256 === asset.sha256,
    `匿名下载 ${asset.name} 的大小或 SHA256 不一致`);
}

function publicReleaseManifest(ctx, candidates, acceptance, security) {
  const images = Object.fromEntries(Object.entries(ctx.images).map(([component, image]) => [component, {
    ref: `${image.name}:${image.version}`,
    digest: candidates.images[component].digest,
    platforms: candidates.images[component].platforms,
    imageIds: candidates.images[component].imageIds,
  }]));
  return { ...ctx.identity, tag: ctx.tag, repository, images, acceptance, security };
}

function publicAsset({ name, bytes, sha256 }) {
  return { name, bytes, sha256 };
}

function assetChecksums(assets) {
  return assets.filter(asset => asset.name !== "SHA256SUMS")
    .map(asset => `${asset.sha256}  ${asset.name}\n`).join("");
}

async function releaseEvidence(ctx) {
  const candidates = await readCandidates(ctx);
  const { acceptance, packages } = await acceptanceEvidence(ctx, candidates);
  const scans = await publishedScans(ctx, candidates);
  const manifest = publicReleaseManifest(ctx, candidates, acceptance, scans.security);
  return { candidates, packages, scans, manifest };
}

export async function prepareAssetHandoff(ctx) {
  const { manifest, packages, scans } = await releaseEvidence(ctx);
  const assets = await prepareAssets(ctx, manifest, packages, scans.assets);
  await writeJson(join(ctx.dir, "asset-receipt.json"), { ...ctx.identity, assets: assets.map(publicAsset) });
}

async function checkPreparedAssets(ctx, { manifest, packages, scans }) {
  const directory = join(ctx.input, "release-assets");
  const stage = join(directory, "assets");
  const receipt = await readJson(join(directory, "asset-receipt.json"));
  checkIdentity(receipt, ctx);
  const source = `feronavi-source-${ctx.version}.tar.gz`;
  const installer = `feronavi-installer-${ctx.version}.tar.gz`;
  const names = [
    ...Object.keys(docs), source, source + ".manifest.json", installer, installer + ".sha256",
    ...packages.map(pkg => pkg.archive), ...scans.assets.map(asset => asset.name), "RELEASE_MANIFEST.json", "SHA256SUMS",
  ].sort();
  requireRelease(Array.isArray(receipt.assets) && isDeepStrictEqual(receipt.assets.map(asset => asset.name).sort(), names) &&
    isDeepStrictEqual((await readdir(stage)).sort(), names), "Actions 公开附件与白名单不一致");
  const assets = [];
  for (const name of names) {
    const claim = receipt.assets.find(asset => asset.name === name);
    exactlyKeys(claim, ["name", "bytes", "sha256"], `${name} 附件回执`);
    const path = join(stage, name);
    requireRelease(Number.isSafeInteger(claim.bytes) && claim.bytes > 0 && claim.bytes === (await ordinaryFile(path)).size &&
      typeof claim.sha256 === "string" && sha256.test(claim.sha256) && claim.sha256 === await fileHash(path),
    `Actions 附件 ${name} 大小或 SHA256 不一致`);
    assets.push({ ...claim, path });
  }
  requireRelease(isDeepStrictEqual(await readJson(join(stage, "RELEASE_MANIFEST.json")), manifest), "Actions 发布清单与验收记录不一致");
  requireRelease(await readFile(join(stage, "SHA256SUMS"), "utf8") === assetChecksums(assets), "Actions 附件 SHA256SUMS 不一致");
  for (const evidence of [...packages.map(pkg => ({ ...pkg, name: pkg.archive })), ...scans.assets]) {
    requireRelease(assets.find(asset => asset.name === evidence.name).sha256 === evidence.sha256,
      `Actions 附件 ${evidence.name} 与验收证据 SHA256 不一致`);
  }
  return assets;
}

export async function publish(ctx) {
  const evidence = await releaseEvidence(ctx);
  const { candidates, manifest } = evidence;
  const assets = await checkPreparedAssets(ctx, evidence);
  await ctx.beforePublication?.();
  const publishPrepared = authenticated => publishVerified(authenticated, candidates, manifest, assets);
  if (ctx.withRegistryLogin) return ctx.withRegistryLogin(publishPrepared);
  return publishPrepared(ctx);
}

async function publishVerified(ctx, candidates, manifest, assets) {
  const notes = join(ctx.root, "scripts", "release", "notes.md");
  requireRelease((await ordinaryFile(notes)).size > 0, "GitHub Release 说明为空");
  const remote = registry(ctx);
  await requireUnpublished(ctx);
  for (const image of Object.values(ctx.images)) await remote.requireMissing(image, image.version);
  await checkRegistryCandidates(ctx, remote, candidates);

  for (const [component, image] of Object.entries(ctx.images)) {
    const accepted = manifest.images[component];
    await remote.requireMissing(image, image.version);
    await createManifest(ctx, accepted.ref, [`${image.name}@${accepted.digest}`]);
    const readback = await remote.readManifest(image, image.version);
    requireRelease(readback.digest === accepted.digest, `${accepted.ref} 固定标签摘要不一致`);
    verifyPlatforms(readback, accepted.platforms);
  }

  await releaseCommand(ctx, ["create", ctx.tag, "--title", `Feronavi ${ctx.tag}`, "--notes-file", notes,
    "--draft", "--verify-tag", "--latest=false"], "创建 Release 草稿");
  const drafts = (await listItems(ctx, releasesUrl)).filter(entry => entry.tag_name === ctx.tag);
  requireRelease(drafts.length === 1, "GitHub Release 草稿回读不唯一");
  const release = validateRelease(drafts[0], ctx, true);
  await uploadAssets(ctx, release, assets);
  await requireAssetReadback(ctx, release, assets);

  await releaseCommand(ctx, ["edit", ctx.tag, "--draft=false", "--latest=false"], "发布已核对附件的 Release");
  requireRelease(validateRelease(await getRelease(ctx), ctx, false).id === release.id, "发布后的 GitHub Release ID 不一致");
  for (const asset of assets) await verifyPublicAsset(ctx, asset);

  const appImage = ctx.images.application;
  const acceptedApp = manifest.images.application;
  const latest = { ref: `${appImage.name}:latest`, digest: acceptedApp.digest };
  await createManifest(ctx, latest.ref, [`${appImage.name}@${latest.digest}`]);
  const latestManifest = await remote.readManifest(appImage, "latest");
  requireRelease(latestManifest.digest === latest.digest, "应用镜像 latest 摘要不一致");
  verifyPlatforms(latestManifest, acceptedApp.platforms);
  await releaseCommand(ctx, ["edit", ctx.tag, "--latest"], "将新 GitHub Release 标记为 latest");
  requireRelease(validateRelease(await getRelease(ctx, "latest"), ctx, false).id === release.id, "GitHub Release latest ID 不一致");

  const result = {
    ...ctx.identity, release, images: manifest.images, latest,
    assets: assets.map(({ name, bytes, sha256 }) => ({ name, bytes, sha256 })),
  };
  await writeJson(join(ctx.dir, "publication.json"), result);
}

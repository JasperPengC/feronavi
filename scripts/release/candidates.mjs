import { createReadStream, createWriteStream } from "node:fs";
import { mkdir } from "node:fs/promises";
import { basename, join } from "node:path";
import { pipeline } from "node:stream/promises";
import { setTimeout as delay } from "node:timers/promises";
import { createGzip } from "node:zlib";
import {
  architectures, candidateTag, checkIdentity, digestPattern, exactlyKeys, fileHash, filesNamed, hashBytes, ordinaryFile,
  readJson, repository, requireArchitecture, requireRelease, sha256, writeJson,
} from "./context.mjs";
import { createManifest, mergeRef, registry, verifyChild, verifyPlatforms } from "./registry.mjs";
import { checkScanClaims, reviewScanFiles } from "./scan-evidence.mjs";

export async function inspectImage(ctx, ref, arch, component, expectedImageId) {
  const [{ Id, Architecture, Os, Config }] = JSON.parse(await ctx.run("docker", ["image", "inspect", ref]));
  requireRelease(Os === "linux" && Architecture === arch && digestPattern.test(Id), `${component} 镜像平台或 ID 无效`);
  if (expectedImageId) requireRelease(Id === expectedImageId, `${component} 镜像 ID 与已验收镜像不一致`);
  requireRelease(Config?.Labels?.["org.opencontainers.image.revision"] === ctx.identity.commitSha &&
    Config?.Labels?.["org.opencontainers.image.version"] === ctx.images[component].version,
  `${component} 镜像的提交或版本标签不一致`);
  return Id;
}

async function checkSavedImage(ctx, path, { localTag }, imageId) {
  await ordinaryFile(path);
  const [manifest, ...extra] = JSON.parse(await ctx.run("tar", ["-xOf", path, "manifest.json"]));
  requireRelease(!extra.length && manifest?.RepoTags?.length === 1 && manifest.RepoTags[0] === localTag &&
    /^(?:blobs\/sha256\/)?[a-f0-9]{64}(?:\.json)?$/u.test(manifest.Config), `${localTag} Docker 归档清单无效`);
  const config = await ctx.run("tar", ["-xOf", path, manifest.Config], { encoding: "buffer" });
  requireRelease(`sha256:${hashBytes(config)}` === imageId, `${localTag} 归档镜像与已验容器 ID 不一致`);
}

export async function exportArchives(ctx) {
  const arch = requireArchitecture(ctx);
  const temp = ctx.env.RUNNER_TEMP;
  requireRelease(typeof temp === "string" && temp.startsWith("/"), "缺少 RUNNER_TEMP");
  const receipt = await readJson(join(ctx.root, ".cache", "candidate-deployment", "receipt.json"));
  requireRelease(receipt.commitSha === ctx.identity.commitSha && receipt.version === ctx.version &&
    receipt.architecture === arch && receipt.attempt === ctx.identity.attempt &&
    receipt.run === `https://github.com/${repository}/actions/runs/${ctx.identity.runId}` &&
    receipt.environment === "ci-candidate" && receipt.health?.ok === true && receipt.health.database === "ok",
  "候选部署回执的运行身份或健康状态不一致");
  exactlyKeys(receipt.containers, ["app", "worker", "db", "cache"], "候选部署回执服务");
  const servicesByImage = { application: ["app", "worker"], database: ["db"], cache: ["cache"] };
  const inspected = {};
  for (const [component, image] of Object.entries(ctx.images)) {
    const input = join(temp, "container-os-inputs", `${component}.tar`);
    const imageId = await inspectImage(ctx, image.localTag, arch, component);
    requireRelease(servicesByImage[component].every(service => {
      const container = receipt.containers[service];
      return container?.image === imageId && container.architecture === arch && container.health === "healthy";
    }), `${component} 镜像与运行回执的服务 ID、平台或健康状态不一致`);
    await checkSavedImage(ctx, input, image, imageId);
    inspected[component] = { input, imageId };
  }

  const imageIds = Object.fromEntries(Object.entries(inspected).map(([component, { imageId }]) => [component, imageId]));
  const security = await reviewScanFiles(join(temp, "container-os-evidence"), imageIds);
  await mkdir(ctx.dir, { recursive: true });
  const images = {};
  for (const [component, { localTag, version }] of Object.entries(ctx.images)) {
    const { input, imageId } = inspected[component];
    const archive = `${component}.tar.gz`;
    const destination = join(ctx.dir, archive);
    await pipeline(createReadStream(input), createGzip({ level: 1 }), createWriteStream(destination, { flags: "wx" }));
    images[component] = { localTag, imageId, architecture: arch, version, archive, sha256: await fileHash(destination) };
  }
  await writeJson(join(ctx.dir, "manifest.json"), { ...ctx.identity, arch, images, security });
}

export async function readArchitectureManifest(ctx, directory, arch, { archives = false } = {}) {
  const artifact = await readJson(join(directory, "manifest.json"));
  checkIdentity(artifact, ctx, arch);
  exactlyKeys(artifact.images, Object.keys(ctx.images), "单架构归档的镜像");
  for (const [component, image] of Object.entries(ctx.images)) {
    const claim = artifact.images[component];
    requireRelease(claim?.architecture === arch && claim.localTag === image.localTag &&
      claim.version === image.version && claim.archive === `${component}.tar.gz` && digestPattern.test(claim.imageId),
    `${component} 归档身份无效`);
    requireRelease(sha256.test(claim.sha256) && (!archives || await fileHash(join(directory, claim.archive)) === claim.sha256),
      `${component} 归档 SHA256 与产物清单不一致`);
  }
  const imageIds = Object.fromEntries(Object.entries(artifact.images).map(([component, image]) => [component, image.imageId]));
  const security = checkScanClaims(artifact.security, imageIds, arch);
  return { images: artifact.images, security };
}

export async function pushArchitecture(ctx, arch = requireArchitecture(ctx), artifactDirectory = ctx.dir, validatedArtifact) {
  const { images: claims, security } = validatedArtifact ?? await readArchitectureManifest(ctx, artifactDirectory, arch, { archives: true });
  const remote = registry(ctx);
  for (const image of Object.values(ctx.images)) await remote.requireMissing(image, candidateTag(ctx, image, arch));
  const images = {};
  for (const [component, image] of Object.entries(ctx.images)) {
    const claim = claims[component];
    await ctx.run("docker", ["load", "--input", join(artifactDirectory, claim.archive)]);
    await inspectImage(ctx, image.localTag, arch, component, claim.imageId);
  }
  for (const [component, image] of Object.entries(ctx.images)) {
    const claim = claims[component];
    const tag = candidateTag(ctx, image, arch);
    const ref = `${image.name}:${tag}`;
    await ctx.run("docker", ["tag", claim.imageId, ref]);
    await ctx.run("docker", ["push", "--platform", `linux/${arch}`, ref], { timeout: 1_200_000, operation: `推送 ${ref}` });
    const pushed = await remote.readManifest(image, tag);
    verifyChild(pushed, claim.imageId);
    images[component] = { name: image.name, ref, digest: pushed.digest, imageId: claim.imageId, architecture: arch };
  }
  await writeJson(join(ctx.dir, `pushed-${arch}.json`), { ...ctx.identity, arch, images, security });
}

export async function platformArtifacts(ctx, stem) {
  const paths = await filesNamed(ctx.input, architectures.map(arch => `${stem}-${arch}.json`));
  requireRelease(paths.length === architectures.length, `${stem} 发布产物缺少平台或包含重复平台`);
  const byArch = {};
  for (const path of paths) {
    const arch = architectures.find(candidate => basename(path) === `${stem}-${candidate}.json`);
    requireRelease(!Object.hasOwn(byArch, arch), `${stem} 发布产物包含重复平台 ${arch}`);
    const record = await readJson(path);
    checkIdentity(record, ctx, arch);
    byArch[arch] = record;
  }
  return byArch;
}

export async function mergeCandidates(ctx) {
  const byArch = await platformArtifacts(ctx, "pushed");
  const security = {};
  for (const arch of architectures) {
    exactlyKeys(byArch[arch].images, Object.keys(ctx.images), `${arch} 推送回执的镜像`);
    for (const [component, image] of Object.entries(ctx.images)) {
      const push = byArch[arch].images[component];
      requireRelease(push?.name === image.name && push.ref === `${image.name}:${candidateTag(ctx, image, arch)}` &&
        push.architecture === arch && digestPattern.test(push.digest) && digestPattern.test(push.imageId),
      `${component} ${arch} 单架构推送回执无效`);
    }
    const imageIds = Object.fromEntries(Object.entries(byArch[arch].images).map(([component, image]) => [component, image.imageId]));
    security[arch] = checkScanClaims(byArch[arch].security, imageIds, arch);
  }

  const remote = registry(ctx);
  for (const [component, image] of Object.entries(ctx.images)) {
    await remote.requireMissing(image, candidateTag(ctx, image));
    for (const arch of architectures) {
      const claim = byArch[arch].images[component];
      const remoteChild = await remote.readManifest(image, claim.digest);
      verifyChild(remoteChild, claim.imageId);
    }
  }
  const images = {};
  for (const [component, image] of Object.entries(ctx.images)) {
    const platforms = Object.fromEntries(architectures.map(arch => [arch, byArch[arch].images[component].digest]));
    const imageIds = Object.fromEntries(architectures.map(arch => [arch, byArch[arch].images[component].imageId]));
    requireRelease(platforms.amd64 !== platforms.arm64 && imageIds.amd64 !== imageIds.arm64,
      `${component} 两个平台不能共用摘要或镜像 ID`);
    const ref = mergeRef(ctx, image);
    await createManifest(ctx, ref, architectures.map(arch => `${image.name}@${platforms[arch]}`));
    const result = await remote.readManifest(image, candidateTag(ctx, image));
    verifyPlatforms(result, platforms);
    images[component] = { ref, digest: result.digest, platforms, imageIds };
  }
  await mkdir(ctx.dir, { recursive: true });
  await writeJson(join(ctx.dir, "candidates.json"), { ...ctx.identity, images, security });
}

export async function readCandidates(ctx) {
  const paths = await filesNamed(ctx.input, ["candidates.json"]);
  requireRelease(paths.length === 1, "需要一份且仅一份多架构 candidates.json");
  const record = await readJson(paths[0]);
  checkIdentity(record, ctx);
  exactlyKeys(record.images, Object.keys(ctx.images), "多架构候选的镜像");
  const images = {};
  for (const [component, image] of Object.entries(ctx.images)) {
    const evidence = record.images[component];
    requireRelease(evidence?.ref === mergeRef(ctx, image) && digestPattern.test(evidence.digest),
      `${component} 多架构候选身份无效`);
    exactlyKeys(evidence.platforms, architectures, `${component} 候选摘要平台`);
    exactlyKeys(evidence.imageIds, architectures, `${component} 候选镜像平台`);
    for (const values of [evidence.platforms, evidence.imageIds]) {
      requireRelease(architectures.every(arch => digestPattern.test(values[arch])) && values.amd64 !== values.arm64,
        `${component} 候选平台摘要无效`);
    }
    const { ref, digest } = evidence;
    images[component] = {
      ref, digest,
      platforms: Object.fromEntries(architectures.map(arch => [arch, evidence.platforms[arch]])),
      imageIds: Object.fromEntries(architectures.map(arch => [arch, evidence.imageIds[arch]])),
    };
  }
  return { ...ctx.identity, images, security: record.security };
}

export async function awaitCandidates(ctx, { sleep = delay, now = Date.now } = {}) {
  const originals = {};
  for (const arch of architectures) {
    originals[arch] = await readArchitectureManifest(ctx, join(ctx.input, `verified-record-${arch}`), arch);
  }
  const remote = registry(ctx, { anonymous: true });
  const deadline = now() + 120 * 60_000;
  const images = {};
  const security = Object.fromEntries(architectures.map(arch => [arch, originals[arch].security]));
  for (;;) {
    for (const [component, image] of Object.entries(ctx.images)) {
      const candidate = await remote.readManifest(image, candidateTag(ctx, image), { allowMissing: true });
      if (!candidate) {
        requireRelease(!images[component], `${component} 等待期间候选镜像消失`);
        continue;
      }
      const children = candidate.manifest.manifests;
      const platforms = Object.fromEntries((Array.isArray(children) ? children : []).map(child => [child.platform?.architecture, child.digest]));
      requireRelease(architectures.every(arch => digestPattern.test(platforms[arch])) && platforms.amd64 !== platforms.arm64,
        `${component} 候选镜像平台或摘要无效`);
      verifyPlatforms(candidate, platforms);
      const imageIds = Object.fromEntries(architectures.map(arch => [arch, originals[arch].images[component].imageId]));
      requireRelease(imageIds.amd64 !== imageIds.arm64, `${component} 已验收的平台镜像 ID 重复`);
      for (const arch of architectures) {
        verifyChild(await remote.readManifest(image, platforms[arch]), imageIds[arch]);
      }
      const previous = images[component];
      requireRelease(!previous || previous.digest === candidate.digest, `${component} 等待期间候选镜像摘要改变`);
      images[component] = { ref: mergeRef(ctx, image), digest: candidate.digest, platforms, imageIds };
    }
    const remaining = deadline - now();
    requireRelease(remaining > 0, "等待本机候选镜像超过 120 分钟");
    if (Object.keys(images).length === Object.keys(ctx.images).length) break;
    await sleep(Math.min(60_000, remaining));
  }
  await mkdir(ctx.dir, { recursive: true });
  await writeJson(join(ctx.dir, "candidates.json"), { ...ctx.identity, images, security });
}

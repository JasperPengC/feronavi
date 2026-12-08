import { candidateTag, digestPattern, hashBytes, requireRelease, architectures } from "./context.mjs";

const registryUrl = "https://ghcr.io";
const indexMedia = ["application/vnd.oci.image.index.v1+json", "application/vnd.docker.distribution.manifest.list.v2+json"];
const manifestMedia = ["application/vnd.oci.image.manifest.v1+json", "application/vnd.docker.distribution.manifest.v2+json"];
const acceptedMedia = [...indexMedia, ...manifestMedia].join(", ");

export function registry(ctx, { anonymous = false } = {}) {
  async function getToken(image, action) {
    const path = image.name.slice("ghcr.io/".length);
    const scope = `repository:${path}:${action}`;
    const url = `${registryUrl}/token?${new URLSearchParams({ service: "ghcr.io", scope })}`;
    const headers = {};
    if (!anonymous) {
      const token = ctx.env.GHCR_RELEASE_TOKEN;
      const username = ctx.env.GHCR_RELEASE_USERNAME ?? ctx.env.GITHUB_ACTOR;
      requireRelease(token && /^[a-z0-9][a-z0-9-]*$/iu.test(username ?? ""), "缺少 GHCR 发布用户名或令牌");
      headers.authorization = "Basic " + Buffer.from(`${username}:${token}`).toString("base64");
    }
    const response = await ctx.request(url, { headers });
    requireRelease(response.ok, `GHCR ${path} 的 ${action} 权限检查失败（HTTP ${response.status}）`);
    const result = await response.json();
    const token = result.token ?? result.access_token;
    requireRelease(typeof token === "string" && token.length > 0, `GHCR 未返回 ${action} 令牌`);
    // GHCR currently rejects unauthorised push-only requests; never treat a pull-only
    // token obtained via a combined challenge as proof of push permission.
    if (result.scope !== undefined) {
      requireRelease(result.scope.startsWith(`repository:${path}:`) && result.scope.split(":").at(-1).split(",").includes(action),
        `GHCR 拒绝 ${path} 的 ${action} 权限`);
    }
    return token;
  }

  async function readManifest(image, reference, { allowMissing = false } = {}) {
    const token = await getToken(image, "pull");
    const url = `${registryUrl}/v2/${image.name.slice("ghcr.io/".length)}/manifests/${reference}`;
    const response = await ctx.request(url, { headers: { authorization: `Bearer ${token}`, accept: acceptedMedia } });
    if (allowMissing && response.status === 404) {
      const result = await response.json();
      requireRelease(result.errors?.length === 1 && result.errors[0].code === "MANIFEST_UNKNOWN",
        `GHCR ${image.name}:${reference} 的 HTTP 404 并非缺少 manifest`);
      return null;
    }
    requireRelease(response.ok, `GHCR ${image.name}:${reference} 读取失败（HTTP ${response.status}）`);
    const content = Buffer.from(await response.arrayBuffer());
    const digest = response.headers.get("docker-content-digest");
    requireRelease(digest === `sha256:${hashBytes(content)}` && (!digestPattern.test(reference) || reference === digest),
      `GHCR ${image.name}:${reference} manifest 摘要不一致`);
    const manifest = JSON.parse(content.toString("utf8"));
    const mediaType = manifest.mediaType ?? response.headers.get("content-type")?.split(";")[0].trim();
    requireRelease(manifest.schemaVersion === 2 && [...indexMedia, ...manifestMedia].includes(mediaType),
      `GHCR ${image.name}:${reference} manifest 格式无效`);
    return { digest, manifest, mediaType };
  }

  return {
    readManifest,
    async requirePush(image) { await getToken(image, "push"); },
    async requireMissing(image, reference) {
      requireRelease(await readManifest(image, reference, { allowMissing: true }) === null,
        `GHCR 标签已存在：${image.name}:${reference}`);
    },
  };
}

export function verifyChild(record, imageId) {
  requireRelease(manifestMedia.includes(record.mediaType) && record.manifest.config?.digest === imageId,
    "GHCR 单架构 manifest 所指镜像 ID 不一致");
}

export function verifyPlatforms(record, expected) {
  const entries = record.manifest.manifests;
  requireRelease(indexMedia.includes(record.mediaType) && Array.isArray(entries) && entries.length === architectures.length,
    "GHCR 多架构 manifest 缺少平台或包含多余平台");
  const found = new Set();
  for (const entry of entries) {
    const { os, architecture, variant, ...extra } = entry.platform ?? {};
    requireRelease(os === "linux" && architectures.includes(architecture) &&
      (variant === undefined || (architecture === "arm64" && variant === "v8") || (architecture === "amd64" && variant === "v1")) &&
      Object.keys(extra).length === 0 && !found.has(architecture),
    "GHCR 多架构 manifest 含重复或非预期平台");
    requireRelease(manifestMedia.includes(entry.mediaType) && entry.digest === expected[architecture],
      `GHCR linux/${architecture} 平台摘要与验收镜像不一致`);
    found.add(architecture);
  }
}

export function mergeRef(ctx, image) {
  return `${image.name}:${candidateTag(ctx, image)}`;
}

export async function createManifest(ctx, ref, sources) {
  await ctx.run("docker", ["buildx", "imagetools", "create", "--prefer-index=false", "--tag", ref, ...sources], {
    operation: `创建 ${ref}`,
  });
}

export async function checkRegistryCandidates(ctx, remote, candidates) {
  for (const [component, image] of Object.entries(ctx.images)) {
    const evidence = candidates.images[component];
    const index = await remote.readManifest(image, evidence.digest);
    verifyPlatforms(index, evidence.platforms);
    for (const arch of architectures) {
      verifyChild(await remote.readManifest(image, evidence.platforms[arch]), evidence.imageIds[arch]);
    }
  }
}

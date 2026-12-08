import { mkdir } from "node:fs/promises";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { isDeepStrictEqual } from "node:util";
import { scanSummary, summarize } from "../check-container-vulnerabilities.mjs";
import { architectures, digestPattern, exactlyKeys, fileHash, readJson, requireRelease, sha256, writeJson } from "./context.mjs";

const components = ["application", "database", "cache"];
const vulnerabilityFields = ["VulnerabilityID", "PkgName", "InstalledVersion", "FixedVersion", "Severity", "PrimaryURL"];
const select = (value, keys) => Object.fromEntries(keys.filter(key => Object.hasOwn(value, key)).map(key => [key, value[key]]));
const safeToken = /^[A-Za-z0-9][A-Za-z0-9_.:+~()@/-]*$/u;

function safeReport(report, component) {
  requireRelease(digestPattern.test(report.Metadata?.ImageID), "无效的镜像 ID");
  const os = select(report.Metadata.OS, ["Family", "Name", "EOSL"]);
  requireRelease(safeToken.test(os.Family ?? "") && safeToken.test(os.Name ?? "") &&
    (os.EOSL === undefined || typeof os.EOSL === "boolean"), "无效的 OS 元数据");
  return {
    ...select(report, ["SchemaVersion", "ArtifactType"]),
    ArtifactName: `${component}.tar`,
    Metadata: { ImageID: report.Metadata.ImageID, OS: os },
    Results: report.Results.map(result => {
      requireRelease(typeof result.Type === "string" && safeToken.test(result.Type), "无效的 OS 扫描类型");
      const clean = { Target: `${component}.tar`, Class: result.Class, Type: result.Type };
      if (result.Vulnerabilities !== undefined) clean.Vulnerabilities = result.Vulnerabilities.map(entry => {
        const vuln = select(entry, vulnerabilityFields);
        for (const key of ["VulnerabilityID", "PkgName", "InstalledVersion", "Severity"]) {
          requireRelease(typeof vuln[key] === "string" && safeToken.test(vuln[key]), "无效的 OS 漏洞字段");
        }
        if (vuln.FixedVersion !== undefined) {
          requireRelease(typeof vuln.FixedVersion === "string", "无效的 OS 漏洞修复版本");
          requireRelease(vuln.FixedVersion.split(/,\s*/u).every(value => value === "" || safeToken.test(value)), "无效的 OS 漏洞修复版本");
        }
        if (Object.hasOwn(vuln, "PrimaryURL") && (typeof vuln.PrimaryURL !== "string" || !/^https:\/\/[a-z0-9.-]+\/[A-Za-z0-9_.:/%~+-]+$/iu.test(vuln.PrimaryURL))) {
          delete vuln.PrimaryURL;
        }
        return vuln;
      });
      return clean;
    }),
  };
}

export async function sanitizeScans(input, output) {
  await mkdir(output, { recursive: true });
  const reports = [], errors = [];
  for (const component of components) {
    const name = `${component}.json`;
    try {
      const raw = await readJson(join(input, name));
      summarize(raw, name);
      const clean = safeReport(raw, component);
      const summary = summarize(clean, name);
      await writeJson(join(output, name), clean);
      reports.push(summary);
    } catch (error) {
      errors.push({ path: name, message: error.code === "ENOENT" ? "扫描报告缺失" : "扫描报告格式无效" });
    }
  }
  const summary = scanSummary(reports, errors);
  await writeJson(join(output, "summary.json"), summary);
  return summary.errors.length === 0 && summary.blocking === 0;
}

export function checkScanClaims(claims, imageIds, label) {
  exactlyKeys(claims, ["images", "summary"], `${label} OS 扫描证据`);
  exactlyKeys(claims.images, components, `${label} OS 扫描镜像`);
  requireRelease(typeof claims.summary?.sha256 === "string" && sha256.test(claims.summary.sha256), `${label} OS 扫描摘要哈希无效`);
  const images = {};
  for (const component of components) {
    const claim = claims.images[component];
    requireRelease(claim?.imageId === imageIds[component] && digestPattern.test(claim.imageId) &&
      typeof claim.sha256 === "string" && sha256.test(claim.sha256), `${label} ${component} OS 扫描镜像 ID 或哈希不一致`);
    images[component] = { imageId: claim.imageId, sha256: claim.sha256 };
  }
  return { images, summary: { sha256: claims.summary.sha256 } };
}

export async function reviewScanFiles(directory, imageIds, expected) {
  async function readEvidence(name) {
    const path = join(directory, name);
    try {
      return { record: await readJson(path), sha256: await fileHash(path) };
    } catch (error) {
      throw new Error(`OS 扫描证据 ${name} 缺失或格式无效`, { cause: error });
    }
  }
  const images = {};
  const summaries = [];
  for (const component of components) {
    const name = `${component}.json`;
    const { record, sha256 } = await readEvidence(name);
    const imageId = record.Metadata?.ImageID;
    requireRelease(imageId === imageIds[component], `${component} OS 扫描证据的镜像 ID 不一致`);
    requireRelease(isDeepStrictEqual(record, safeReport(record, component)), `${component} OS 扫描报告包含不允许发布的字段`);
    summaries.push(summarize(record, name));
    images[component] = { imageId, sha256 };
  }
  const summary = await readEvidence("summary.json");
  requireRelease(summary.record.blocking === 0 && isDeepStrictEqual(summary.record, scanSummary(summaries, [])),
    "OS 扫描摘要与三镜像的通过结果不一致");
  const evidence = { images, summary: { sha256: summary.sha256 } };
  if (expected) requireRelease(isDeepStrictEqual(evidence, expected), "OS 扫描证据的 SHA256 与候选回执不一致");
  return evidence;
}

export async function publishedScans(ctx, candidates) {
  exactlyKeys(candidates.security, architectures, "OS 扫描证据平台");
  const assets = [];
  const security = {};
  for (const arch of architectures) {
    const ids = Object.fromEntries(components.map(component => [component, candidates.images[component].imageIds[arch]]));
    const expected = checkScanClaims(candidates.security[arch], ids, arch);
    const directory = join(ctx.input, `container-os-vulnerabilities-${arch}`);
    const claims = await reviewScanFiles(directory, ids, expected);
    const assetFor = item => {
      const name = `container-os-${arch}-${item}.json`;
      const { sha256 } = item === "summary" ? claims.summary : claims.images[item];
      assets.push({ name, sha256, path: join(directory, `${item}.json`) });
      return name;
    };
    security[arch] = {
      images: Object.fromEntries(components.map(component =>
        [component, { ...claims.images[component], asset: assetFor(component) }])),
      summary: { ...claims.summary, asset: assetFor("summary") },
    };
  }
  return { assets, security };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    const [input, output] = process.argv.slice(2);
    requireRelease(input && output, "用法：node scripts/release/scan-evidence.mjs <raw-directory> <output-directory>");
    const passed = await sanitizeScans(input, output);
    if (!passed) {
      console.error("OS 扫描未通过，请查看已净化的摘要产物");
      process.exitCode = 1;
    }
  } catch (error) {
    console.error(error.message);
    process.exitCode = 1;
  }
}

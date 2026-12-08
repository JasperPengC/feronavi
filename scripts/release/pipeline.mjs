import { pathToFileURL } from "node:url";
import { makeContext, requireRelease } from "./context.mjs";

const commands = {
  preflight: async ctx => (await import("./publication.mjs")).preflight(ctx),
  export: async ctx => (await import("./candidates.mjs")).exportArchives(ctx),
  "push-arch": async ctx => (await import("./candidates.mjs")).pushArchitecture(ctx),
  "merge-candidates": async ctx => (await import("./candidates.mjs")).mergeCandidates(ctx),
  "public-acceptance": async ctx => (await import("./acceptance.mjs")).publicAcceptance(ctx),
  publish: async ctx => (await import("./publication.mjs")).publish(ctx),
};

export async function runReleaseCommand(command, options) {
  requireRelease(Object.hasOwn(commands, command), `未知发布命令，可用命令：${Object.keys(commands).join(" ")}`);
  return commands[command](await makeContext(options));
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    requireRelease(process.argv.length === 3, "用法：node scripts/release/pipeline.mjs <command>");
    await runReleaseCommand(process.argv[2]);
    console.log(`发布步骤 ${process.argv[2]} 完成`);
  } catch (error) {
    console.error(error.message);
    process.exitCode = 1;
  }
}

import { execFileSync } from "node:child_process";
import { privateDocumentationPaths } from "./lib/public-document-policy.mjs";

const names = execFileSync("git", ["ls-files", "-z"], { encoding: "utf8" }).split("\0").filter(Boolean);
const rejected = privateDocumentationPaths(names);
if (rejected.length) {
  process.stderr.write("开发资料仍被 Git 跟踪：\n" + rejected.join("\n") + "\n");
  process.exitCode = 1;
} else {
  process.stdout.write("公开文档边界通过；开发资料未进入 Git 索引。\n");
}

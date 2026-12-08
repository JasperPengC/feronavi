// @vitest-environment node
import { execFileSync, spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { describe, expect, it } from "vitest";
import { buildSite } from "../scripts/build-docs-site.mjs";

describe("研发资料的公开边界", () => {
  it("拒绝把文档站写到源文档目录，避免清理派生页面时覆写源文件", () => {
    const directory = mkdtempSync(join(tmpdir(), "feronavi-public-output-"));
    try {
      writeFileSync(join(directory, "README.md"), "# 用户指南\n");
      expect(() => buildSite(directory, directory)).toThrow(/输出目录/);
      expect(readFileSync(join(directory, "README.md"), "utf8")).toBe("# 用户指南\n");
    } finally {
      rmSync(directory, { recursive: true, force: true });
    }
  });

  it("公开站保留用户指南并排除本机开发、架构和权限过程资料", () => {
    const directory = mkdtempSync(join(tmpdir(), "feronavi-public-docs-"));
    try {
      for (const name of ["README.md", "README.en.md", "UPGRADING.md", "CLI.md", "CLI.en.md", "CODE_MODE.md", "SECURITY.md", "CHANGELOG.md"]) {
        writeFileSync(join(directory, name), "# 用户指南\n");
      }
      for (const name of ["testing.md", "architecture.md", "reference/permissions.md"]) {
        mkdirSync(dirname(join(directory, name)), { recursive: true });
        writeFileSync(join(directory, name), "# PRIVATE_PROCESS_SENTINEL\n");
      }
      const output = join(directory, "site");
      mkdirSync(output);
      writeFileSync(join(output, "testing.html"), "PRIVATE_PROCESS_SENTINEL");
      const result = buildSite(directory, output);
      expect(result.pages).toEqual(expect.arrayContaining(["upgrading.html", "cli.html", "code-mode.html", "security.html"]));
      expect(result.pages).not.toContain("testing.html");
      expect(result.pages).not.toContain("architecture.html");
      expect(existsSync(join(output, "testing.html"))).toBe(false);
      expect(result.pages.every(name => !readFileSync(join(output, name), "utf8").includes("PRIVATE_PROCESS_SENTINEL"))).toBe(true);
    } finally {
      rmSync(directory, { recursive: true, force: true });
    }
  });

  it("已被 Git 跟踪的开发资料即使后来被忽略也触发公开门禁", () => {
    const directory = mkdtempSync(join(tmpdir(), "feronavi-public-index-"));
    try {
      execFileSync("git", ["init", "--quiet"], { cwd: directory });
      mkdirSync(join(directory, "docs/evidence"), { recursive: true });
      writeFileSync(join(directory, "docs/evidence/result.json"), "{}\n");
      writeFileSync(join(directory, "README.md"), "# 用户指南\n");
      execFileSync("git", ["add", "--all"], { cwd: directory });
      writeFileSync(join(directory, ".gitignore"), "docs/*\n");
      const result = spawnSync(process.execPath, [resolve("scripts/check-public-docs.mjs")], {
        cwd: directory, encoding: "utf8",
      });
      expect(result.status).toBe(1);
      expect(result.stderr).toContain("docs/evidence/result.json");
    } finally {
      rmSync(directory, { recursive: true, force: true });
    }
  });

  it("公开发布快照只放行列明的用户页面，邻近内部文档仍阻断", () => {
    const directory = mkdtempSync(join(tmpdir(), "feronavi-public-release-"));
    try {
      execFileSync("git", ["init", "--quiet"], { cwd: directory });
      for (const name of ["scripts/release/notes.md", "scripts/release/sites/website/src/content/docs/zh/releases.mdx"]) {
        mkdirSync(dirname(join(directory, name)), { recursive: true }); writeFileSync(join(directory, name), "public fixture\n");
      }
      execFileSync("git", ["add", "--all"], { cwd: directory });
      const check = () => spawnSync(process.execPath, [resolve("scripts/check-public-docs.mjs")], { cwd: directory, encoding: "utf8" });
      expect(check().status).toBe(0);
      writeFileSync(join(directory, "scripts/release/sites/website/src/content/docs/zh/private-audit.mdx"), "private\n");
      execFileSync("git", ["add", "--all"], { cwd: directory });
      expect(check().status).toBe(1);
    } finally { rmSync(directory, { recursive: true, force: true }); }
  });

  it("用户指南、许可证及展示截图通过 Git 公开门禁", () => {
    const directory = mkdtempSync(join(tmpdir(), "feronavi-public-allowed-"));
    try {
      execFileSync("git", ["init", "--quiet"], { cwd: directory });
      for (const name of ["README.md", "CLI.en.md", "LICENSE", "docs/screenshots/01-workbench-dark.png", "packages/feronavi-cli/README.md"]) {
        mkdirSync(dirname(join(directory, name)), { recursive: true });
        writeFileSync(join(directory, name), "public fixture\n");
      }
      execFileSync("git", ["add", "--all"], { cwd: directory });
      const result = spawnSync(process.execPath, [resolve("scripts/check-public-docs.mjs")], {
        cwd: directory, encoding: "utf8",
      });
      expect(result.status).toBe(0);
    } finally {
      rmSync(directory, { recursive: true, force: true });
    }
  });
});

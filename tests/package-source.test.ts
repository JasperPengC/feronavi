// @vitest-environment node
import { execFileSync } from "node:child_process";
import {
  mkdtempSync,
  mkdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { describe, expect, it } from "vitest";

const script = resolve("scripts/package-source.mjs");

describe("源码发布包的公开边界", () => {
  it("保留源码、测试、README素材和许可证，排除过程文档、贡献入口和凭据", () => {
    const directory = mkdtempSync(join(tmpdir(), "feronavi-source-test-"));
    const output = join(tmpdir(), `feronavi-source-test-${Date.now()}.tar.gz`);
    try {
      execFileSync("git", ["init", "--quiet"], { cwd: directory });
      const fixtures = [
        "README.md",
        "CHANGELOG.md",
        "UPGRADING.md",
        "docs/screenshots/10-workbench-light.png",
        "docs/screenshots/11-wiki-light.png",
        "docs/screenshots/01-workbench-dark.png",
        "docs/screenshots/04-wiki-dark.png",
        "docs/deploy.md",
        "docs/superpowers/plans/private-plan.md",
        "docs/evidence/private-result.json",
        "docs/验收/private-report.md",
        "docs/audit-private.md",
        "PRODUCT.md",
        "AGENTS.md",
        "CONTRIBUTING.md",
        "CLA.md",
        ".github/PULL_REQUEST_TEMPLATE.md",
        ".github/ISSUE_TEMPLATE/bug_report.yml",
        ".claude/settings.json",
        "src/CLAUDE.md",
        "packages/tool/node_modules/cached.js",
        "packages/tool/.env.local",
        "tests/example.test.ts",
        "src/example.ts",
        "src/private-plan.md",
        "scripts/private-design.mmd",
        "packages/feronavi-cli/docs/private-review.md",
        "packages/feronavi-cli/docs/private-result.json",
        "scripts/package-source.mjs",
        "package.json",
        "patches/postgres@3.4.9.patch",
        ".env.example",
        ".env.production",
        "release.pem",
        "src/service.key",
        "src/service.PEM",
        "secrets/token.json",
        "src/secrets/config.json",
        "public/design-key.svg",
        "packages/feronavi-mcp/LICENSE",
      ];
      for (const file of fixtures) {
        mkdirSync(dirname(join(directory, file)), { recursive: true });
        writeFileSync(join(directory, file), "test fixture\n");
      }
      execFileSync("git", ["add", "--all"], { cwd: directory });
      mkdirSync(join(directory, "src/client/routes"), { recursive: true });
      writeFileSync(join(directory, "src/client/routes/AssistantPage.tsx"), "export const AssistantPage = () => null;\n");
      execFileSync(process.execPath, [script, output], { cwd: directory });
      const archivePaths = execFileSync("tar", ["-tzf", output], {
        encoding: "utf8",
      })
        .trim()
        .split("\n");
      const manifest = JSON.parse(
        readFileSync(output + ".manifest.json", "utf8"),
      );
      expect(archivePaths).toEqual([
        ".env.example",
        ".github/ISSUE_TEMPLATE/bug_report.yml",
        "CHANGELOG.md",
        "README.md",
        "UPGRADING.md",
        "docs/screenshots/01-workbench-dark.png",
        "docs/screenshots/04-wiki-dark.png",
        "docs/screenshots/10-workbench-light.png",
        "docs/screenshots/11-wiki-light.png",
        "package.json",
        "packages/feronavi-mcp/LICENSE",
        "patches/postgres@3.4.9.patch",
        "public/design-key.svg",
        "scripts/package-source.mjs",
        "src/client/routes/AssistantPage.tsx",
        "src/example.ts",
        "tests/example.test.ts",
      ]);
      expect(
        manifest.files.map((entry: { path: string }) => entry.path),
      ).toEqual(archivePaths);
    } finally {
      rmSync(directory, { recursive: true, force: true });
      for (const suffix of ["", ".files", ".manifest.json"])
        rmSync(output + suffix, { force: true });
    }
  });

  it("拒绝缺少既有助手和备份入口的产品快照", () => {
    const directory = mkdtempSync(join(tmpdir(), "feronavi-source-incomplete-"));
    try {
      execFileSync("git", ["init", "--quiet"], { cwd: directory });
      mkdirSync(join(directory, "src/server"), { recursive: true });
      writeFileSync(join(directory, "src/server/app.ts"), "export const app = {};\n");
      expect(() => execFileSync(process.execPath, [script, join(directory, "incomplete.tar.gz")], { cwd: directory, stdio: "pipe" }))
        .toThrow(/Incomplete product source/);
    } finally {
      rmSync(directory, { recursive: true, force: true });
    }
  });
});

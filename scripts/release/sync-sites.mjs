/** Publish only the reviewed site tree after the product Release is public. */
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { applySnapshot, git, hash, safePath } from "./site-snapshot.mjs";
import { checkIdentity, readJson } from "./context.mjs";

const root = resolve(import.meta.dirname, "../..");
const config = JSON.parse(
  readFileSync(join(import.meta.dirname, "sites/manifest.json"), "utf8"),
);
const allowed = {
  website: { repository: "JasperPengC/feronavi-website" },
  profile: { repository: "feronavi/.github" },
};
const version = JSON.parse(
  readFileSync(join(root, "package.json"), "utf8"),
).version;
assert.equal(config.version, version);
export async function syncSites(ctx, command, name) {
  assert.equal(ctx.version, version, "site context version mismatch");
  assert(["preflight", "publish"].includes(command), "unknown command");
  const token = ctx.env.GH_TOKEN;
  assert(token, "missing existing local GitHub login");
  const targets = name ? [name] : Object.keys(allowed);
  assert(
    targets.every((name) => Object.hasOwn(allowed, name)),
    "unknown site",
  );
  const api = async (path, token) => {
    const response = await fetch(`https://api.github.com/${path}`, {
      headers: {
        Authorization: `Bearer ${token}`,
        Accept: "application/vnd.github+json",
      },
      signal: AbortSignal.timeout(30000),
    });
    assert(response.ok, `GitHub read ${path}: ${response.status}`);
    return response.json();
  };
  for (const name of targets) {
    const spec = config.sites[name],
      expected = allowed[name];
    assert.equal(spec.repository, expected.repository);
    assert.equal(spec.branch, "main");
    if (command === "preflight") {
      const repo = await api(`repos/${expected.repository}`, token);
      assert(
        repo.permissions?.push,
        `${name}: token account lacks repository push permission`,
      );
      const ref = await api(
        `repos/${expected.repository}/git/ref/heads/main`,
        token,
      );
      assert.equal(
        ref.object.sha,
        spec.base,
        `${name}: remote baseline changed`,
      );
      if (name === "website") {
        // Private repositories require Commit statuses: Read in addition to Contents.
        const status = await api(
          `repos/${expected.repository}/commits/${spec.base}/status`,
          token,
        );
        assert.equal(
          status.sha,
          spec.base,
          "website: deployment status does not match reviewed baseline",
        );
        assert(
          Array.isArray(status.statuses),
          "website: invalid deployment status response",
        );
      }
      console.log(
        `${name}: repository identity and reviewed baseline verified`,
      );
      continue;
    }
    assert.equal(command, "publish");
    const publication = await readJson(join(ctx.dir, "publication.json"));
    checkIdentity(publication, ctx);
    assert.equal(publication.release?.tag, `v${version}`);
    assert.equal(
      publication.release?.url,
      `https://github.com/JasperPengC/feronavi/releases/tag/v${version}`,
    );
    assert(
      Number.isSafeInteger(publication.release?.id) &&
        publication.release.id > 0,
    );
    const release = await api(
      `repos/JasperPengC/feronavi/releases/tags/v${version}`,
      token,
    );
    assert.equal(release.draft, false);
    assert.equal(release.prerelease, false);
    assert.equal(
      release.id,
      publication.release.id,
      "publication Release ID mismatch",
    );
    assert.equal(release.tag_name, publication.release.tag);
    assert.equal(release.html_url, publication.release.url);
    const latest = await api(
      "repos/JasperPengC/feronavi/releases/latest",
      token,
    );
    assert.equal(
      latest.id,
      publication.release.id,
      "publication is no longer latest",
    );
    const directory = resolve(
      process.env.RELEASE_SITES_DIR ??
        `.cache/release-sites/${ctx.identity.runId}`,
    );
    mkdirSync(directory, { recursive: true, mode: 0o700 });
    const checkout = join(directory, name);
    const auth = `AUTHORIZATION: basic ${Buffer.from(`x-access-token:${token}`).toString("base64")}`;
    const env = {
      ...process.env,
      GIT_CONFIG_COUNT: "1",
      GIT_CONFIG_KEY_0: "http.https://github.com/.extraheader",
      GIT_CONFIG_VALUE_0: auth,
      GIT_TERMINAL_PROMPT: "0",
    };
    const runGit = (args) => {
      try {
        return execFileSync("git", args, {
          env,
          encoding: "utf8",
          maxBuffer: 8 * 1024 * 1024,
        }).trim();
      } catch {
        throw new Error(`${name}: git operation failed; no automatic retry`);
      }
    };
    runGit([
      "clone",
      "--quiet",
      "--single-branch",
      "--branch",
      "main",
      `https://github.com/${expected.repository}.git`,
      checkout,
    ]);
    const overlay = join(import.meta.dirname, "sites", name);
    applySnapshot(checkout, overlay, spec);
    if (name === "website") {
      const buildEnv = Object.fromEntries(
        Object.entries(process.env).filter(
          ([key]) => !/(?:TOKEN|SECRET|PASSWORD|GIT_CONFIG)/u.test(key),
        ),
      );
      for (const args of [["ci"], ["test"], ["run", "check"], ["run", "build"]])
        execFileSync("npm", args, {
          cwd: checkout,
          stdio: "inherit",
          env: buildEnv,
        });
    }
    git(checkout, "diff", "--exit-code");
    assert.equal(
      git(checkout, "write-tree"),
      spec.tree,
      "site build changed reviewed index",
    );
    git(checkout, "config", "user.name", git(root, "config", "user.name"));
    git(checkout, "config", "user.email", git(root, "config", "user.email"));
    assert.match(spec.sourceCommit, /^[a-f0-9]{40}$/u);
    assert(
      spec.author?.name &&
        spec.author?.email &&
        !/[\r\n<>]/u.test(spec.author.name + spec.author.email),
      "invalid reviewed author",
    );
    // 保留已审阅文案的作者归属，发布提交者使用本机已配置身份。
    git(
      checkout,
      "commit",
      "--author",
      `${spec.author.name} <${spec.author.email}>`,
      "-m",
      `docs: 同步 ${version} 正式发布与双架构安装说明`,
    );
    const commit = git(checkout, "rev-parse", "HEAD");
    const current = await api(
      `repos/${expected.repository}/git/ref/heads/main`,
      token,
    );
    assert.equal(
      current.object.sha,
      spec.base,
      `${name}: remote changed during validation`,
    );
    runGit(["-C", checkout, "push", "origin", "HEAD:refs/heads/main"]);
    const actual = await api(
      `repos/${expected.repository}/git/ref/heads/main`,
      token,
    );
    assert.equal(actual.object.sha, commit);
    const actualTree = await api(
      `repos/${expected.repository}/git/commits/${commit}`,
      token,
    );
    assert.equal(actualTree.tree.sha, spec.tree);
    if (name === "website") {
      let deployed = false;
      for (let attempt = 0; attempt < 12; attempt++) {
        const status = await api(
          `repos/${expected.repository}/commits/${commit}/status`,
          token,
        );
        const vercel = status.statuses.find(
          (entry) => entry.context === "Vercel",
        );
        if (vercel?.state === "success") {
          deployed = true;
          break;
        }
        assert(
          !["failure", "error"].includes(vercel?.state),
          "Vercel deployment failed",
        );
        if (attempt < 11)
          await new Promise((resolve) => setTimeout(resolve, 60000));
      }
      assert(deployed, "Vercel deployment did not complete within 12 minutes");
      for (const locale of ["zh", "en"]) {
        const response = await fetch(
          `https://feronavi.com/${locale}/docs/releases/?release=${version}`,
          { signal: AbortSignal.timeout(30000) },
        );
        assert(response.ok, "website release page unavailable");
        const html = await response.text();
        assert(
          config.components.every((component) => html.includes(component)),
          "website release page has stale components",
        );
        assert(
          html.includes(spec.liveMarkers[locale]),
          "website release page still a preview",
        );
      }
    } else {
      const response = await fetch(
        `https://raw.githubusercontent.com/${expected.repository}/${commit}/profile/README.md`,
        { signal: AbortSignal.timeout(30000) },
      );
      assert(response.ok, "public profile unavailable");
      const expectedFile = spec.files.find(
        (entry) => entry.path === safePath("profile/README.md"),
      );
      assert.equal(
        hash(Buffer.from(await response.arrayBuffer())),
        expectedFile.sha256,
      );
    }
    writeFileSync(
      join(directory, `${name}.json`),
      JSON.stringify(
        {
          ...ctx.identity,
          repository: expected.repository,
          commit,
          tree: spec.tree,
          verifiedAt: new Date().toISOString(),
        },
        null,
        2,
      ) + "\n",
      { flag: "wx" },
    );
    console.log(`${name}: published and verified ${commit}`);
  }
}

if (
  process.argv[1] &&
  import.meta.url === pathToFileURL(process.argv[1]).href
) {
  try {
    const [command, name, runId, ...extra] = process.argv.slice(2);
    assert(
      extra.length === 0 && ["preflight", "publish"].includes(command),
      "用法：sync-sites.mjs preflight [website|profile] 或 publish website|profile <runId>",
    );
    assert(
      command !== "publish" || (name && /^[1-9][0-9]*$/u.test(runId ?? "")),
      "publish 需要目标站点和已成功的 Actions runId",
    );
    const { makeLocalReleaseContext } = await import("./local-release.mjs");
    const ctx = await makeLocalReleaseContext({
      root,
      runId,
      phase: command === "publish" ? "finalize" : "preflight",
    });
    await syncSites(ctx, command, name);
  } catch (error) {
    console.error(error.message);
    process.exitCode = 1;
  }
}

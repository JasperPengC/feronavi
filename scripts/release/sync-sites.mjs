/** Publish only the reviewed site tree after the product Release is public. */
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { applySnapshot, git, hash, safePath } from './site-snapshot.mjs';

const root = resolve(import.meta.dirname, '../..');
const config = JSON.parse(readFileSync(join(import.meta.dirname, 'sites/manifest.json'), 'utf8'));
const allowed = { website: { repository: 'JasperPengC/feronavi-website', secret: 'WEBSITE_RELEASE_TOKEN' }, profile: { repository: 'feronavi/.github', secret: 'PROFILE_RELEASE_TOKEN' } };
const version = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8')).version;
assert.equal(config.version, version);
assert.equal(process.env.GITHUB_ACTIONS, 'true');
assert.equal(process.env.GITHUB_REPOSITORY, 'JasperPengC/feronavi');
assert.equal(process.env.GITHUB_EVENT_NAME, 'push');
assert.equal(process.env.GITHUB_REF, `refs/tags/v${version}`);
assert.equal(process.env.GITHUB_RUN_ATTEMPT, '1');
const [command, name] = process.argv.slice(2);
const targets = name ? [name] : Object.keys(allowed);
assert(targets.every(name => Object.hasOwn(allowed, name)), 'unknown site');
const api = async (path, token) => {
  const response = await fetch(`https://api.github.com/${path}`, { headers: { Authorization: `Bearer ${token}`, Accept: 'application/vnd.github+json' }, signal: AbortSignal.timeout(30000) });
  assert(response.ok, `GitHub read ${path}: ${response.status}`); return response.json();
};
const tokenFor = name => { const token = process.env[allowed[name].secret]; assert(token, `missing ${allowed[name].secret}`); return token; };
for (const name of targets) {
  const spec = config.sites[name], expected = allowed[name];
  assert.equal(spec.repository, expected.repository); assert.equal(spec.branch, 'main');
  const token = tokenFor(name);
  if (command === 'preflight') {
    const repo = await api(`repos/${expected.repository}`, token);
    assert(repo.permissions?.push, `${name}: token account lacks repository push permission`);
    const ref = await api(`repos/${expected.repository}/git/ref/heads/main`, token);
    assert.equal(ref.object.sha, spec.base, `${name}: remote baseline changed`);
    if (name === 'website') {
      // Private repositories require Commit statuses: Read in addition to Contents.
      const status = await api(`repos/${expected.repository}/commits/${spec.base}/status`, token);
      assert.equal(status.sha, spec.base, 'website: deployment status does not match reviewed baseline');
      assert(Array.isArray(status.statuses), 'website: invalid deployment status response');
    }
    // Fine-grained token scopes are not fully returned by this read-only API.
    console.log(`${name}: repository identity and reviewed baseline verified`);
    continue;
  }
  assert.equal(command, 'publish');
  const release = await api(`repos/JasperPengC/feronavi/releases/tags/v${version}`, process.env.GH_TOKEN);
  assert.equal(release.draft, false); assert.equal(release.prerelease, false);
  const directory = resolve(process.env.RELEASE_SITES_DIR ?? '.cache/release-sites');
  mkdirSync(directory, { recursive: true, mode: 0o700 });
  const checkout = join(directory, name);
  const auth = `AUTHORIZATION: basic ${Buffer.from(`x-access-token:${token}`).toString('base64')}`;
  const env = { ...process.env, GIT_CONFIG_COUNT: '1', GIT_CONFIG_KEY_0: 'http.https://github.com/.extraheader', GIT_CONFIG_VALUE_0: auth, GIT_TERMINAL_PROMPT: '0' };
  const runGit = args => {
    try { return execFileSync('git', args, { env, encoding: 'utf8', maxBuffer: 8 * 1024 * 1024 }).trim(); }
    catch { throw new Error(`${name}: git operation failed; no automatic retry`); }
  };
  runGit(['clone', '--quiet', '--single-branch', '--branch', 'main', `https://github.com/${expected.repository}.git`, checkout]);
  const overlay = join(import.meta.dirname, 'sites', name);
  applySnapshot(checkout, overlay, spec);
  if (name === 'website') {
    const buildEnv = Object.fromEntries(Object.entries(process.env).filter(([key]) => !/(?:TOKEN|SECRET|PASSWORD|GIT_CONFIG)/u.test(key)));
    for (const args of [['ci'], ['test'], ['run', 'check'], ['run', 'build']]) execFileSync('npm', args, { cwd: checkout, stdio: 'inherit', env: buildEnv });
  }
  git(checkout, 'diff', '--exit-code');
  assert.equal(git(checkout, 'write-tree'), spec.tree, 'site build changed reviewed index');
  git(checkout, 'config', 'user.name', 'github-actions[bot]');
  git(checkout, 'config', 'user.email', '41898282+github-actions[bot]@users.noreply.github.com');
  assert.match(spec.sourceCommit, /^[a-f0-9]{40}$/u);
  assert(spec.author?.name && spec.author?.email && !/[\r\n<>]/u.test(spec.author.name + spec.author.email), 'invalid reviewed author');
  // 保留已审阅文案的作者归属；Actions 仅作为发布提交者。
  git(checkout, 'commit', '--author', `${spec.author.name} <${spec.author.email}>`, '-m', `docs: 同步 ${version} 正式发布与双架构安装说明`);
  const commit = git(checkout, 'rev-parse', 'HEAD');
  const current = await api(`repos/${expected.repository}/git/ref/heads/main`, token);
  assert.equal(current.object.sha, spec.base, `${name}: remote changed during validation`);
  runGit(['-C', checkout, 'push', 'origin', 'HEAD:refs/heads/main']);
  const actual = await api(`repos/${expected.repository}/git/ref/heads/main`, token);
  assert.equal(actual.object.sha, commit);
  const actualTree = await api(`repos/${expected.repository}/git/commits/${commit}`, token);
  assert.equal(actualTree.tree.sha, spec.tree);
  if (name === 'website') {
    let deployed = false;
    for (let attempt = 0; attempt < 12; attempt++) {
      const status = await api(`repos/${expected.repository}/commits/${commit}/status`, token);
      const vercel = status.statuses.find(entry => entry.context === 'Vercel');
      if (vercel?.state === 'success') { deployed = true; break; }
      assert(!['failure', 'error'].includes(vercel?.state), 'Vercel deployment failed');
      if (attempt < 11) await new Promise(resolve => setTimeout(resolve, 60000));
    }
    assert(deployed, 'Vercel deployment did not complete within 12 minutes');
    for (const locale of ['zh', 'en']) {
      const response = await fetch(`https://feronavi.com/${locale}/docs/releases/?release=${version}`, { signal: AbortSignal.timeout(30000) });
      assert(response.ok, 'website release page unavailable'); const html = await response.text();
      assert(config.components.every(component => html.includes(component)), 'website release page has stale components');
      assert(html.includes(spec.liveMarkers[locale]), 'website release page still a preview');
    }
  } else {
    const response = await fetch(`https://raw.githubusercontent.com/${expected.repository}/${commit}/profile/README.md`, { signal: AbortSignal.timeout(30000) });
    assert(response.ok, 'public profile unavailable');
    const expectedFile = spec.files.find(entry => entry.path === safePath('profile/README.md'));
    assert.equal(hash(Buffer.from(await response.arrayBuffer())), expectedFile.sha256);
  }
  writeFileSync(join(directory, `${name}.json`), JSON.stringify({ version, repository: expected.repository, commit, tree: spec.tree, verifiedAt: new Date().toISOString() }, null, 2) + '\n');
  console.log(`${name}: published and verified ${commit}`);
}

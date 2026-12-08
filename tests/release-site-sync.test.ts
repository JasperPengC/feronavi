import { afterEach, describe, expect, it } from 'vitest';
import { existsSync, mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { execFileSync, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { pathToFileURL } from 'node:url';

const temps: string[] = [];
const git = (cwd: string, ...args: string[]) => execFileSync('git', args, { cwd, encoding: 'utf8' }).trim();
function fixture() {
  const root = mkdtempSync(join(tmpdir(), 'release-sync-')); temps.push(root);
  const checkout = join(root, 'checkout'), overlay = join(root, 'overlay');
  mkdirSync(checkout); mkdirSync(overlay);
  git(checkout, 'init', '-q'); git(checkout, 'config', 'user.name', 'Test'); git(checkout, 'config', 'user.email', 'test@example.test');
  writeFileSync(join(checkout, 'README.md'), 'old\n'); writeFileSync(join(checkout, 'private.md'), 'do not publish\n');
  git(checkout, 'add', '.'); git(checkout, 'commit', '-qm', 'base'); const base = git(checkout, 'rev-parse', 'HEAD');
  writeFileSync(join(checkout, 'README.md'), 'new\n'); rmSync(join(checkout, 'private.md'));
  git(checkout, 'add', '-A'); const tree = git(checkout, 'write-tree'); git(checkout, 'reset', '--hard', base);
  writeFileSync(join(overlay, 'README.md'), 'new\n');
  const spec = { base, tree, files: [{ path: 'README.md', sha256: createHash('sha256').update('new\n').digest('hex'), overlay: true }] };
  return { checkout, overlay, spec };
}
afterEach(() => { for (const path of temps.splice(0)) rmSync(path, { recursive: true, force: true }); });

async function implementation() { return import('../scripts/release/site-snapshot.mjs'); }
describe('release site snapshot', () => {
  it('applies reviewed public content, removes obsolete tracked content, and reproduces the reviewed tree', async () => {
    const f = fixture(); const { applySnapshot } = await implementation(); applySnapshot(f.checkout, f.overlay, f.spec);
    expect(git(f.checkout, 'write-tree')).toBe(f.spec.tree);
    expect(git(f.checkout, 'ls-files')).toBe('README.md');
    expect(readFileSync(join(f.checkout, 'README.md'), 'utf8')).toBe('new\n');
  });
  it('rejects a changed remote baseline before touching any files', async () => {
    const f = fixture(); git(f.checkout, 'commit', '--allow-empty', '-qm', 'remote change');
    const { applySnapshot } = await implementation(); expect(() => applySnapshot(f.checkout, f.overlay, f.spec)).toThrow(/baseline/);
    expect(readFileSync(join(f.checkout, 'private.md'), 'utf8')).toBe('do not publish\n');
  });
  it('rejects changed overlay bytes before staging the replacement', async () => {
    const f = fixture(); writeFileSync(join(f.overlay, 'README.md'), 'wrong\n');
    const { applySnapshot } = await implementation(); expect(() => applySnapshot(f.checkout, f.overlay, f.spec)).toThrow(/hash/);
    expect(readFileSync(join(f.checkout, 'README.md'), 'utf8')).toBe('old\n');
  });
  it('rejects paths escaping the checkout', async () => {
    const f = fixture(); f.spec.files[0].path = '../escape';
    const { applySnapshot } = await implementation(); expect(() => applySnapshot(f.checkout, f.overlay, f.spec)).toThrow(/path/);
    expect(git(f.checkout, 'status', '--porcelain')).toBe('');
  });
  it('rejects an unreviewed resulting tree', async () => {
    const f = fixture(); f.spec.tree = 'a'.repeat(40);
    const { applySnapshot } = await implementation(); expect(() => applySnapshot(f.checkout, f.overlay, f.spec)).toThrow(/tree/);
  });
});

describe('release site credential preflight', () => {
  function runPreflight(statusCode: number) {
    const directory = mkdtempSync(join(tmpdir(), 'release-status-preflight-')); temps.push(directory);
    const config = JSON.parse(readFileSync('scripts/release/sites/manifest.json', 'utf8'));
    const calls = join(directory, 'calls.jsonl');
    writeFileSync(calls, '');
    const preload = join(directory, 'preload.mjs');
    writeFileSync(preload, `
      import assert from 'node:assert/strict';
      import { appendFileSync } from 'node:fs';
      globalThis.fetch = async (url, options) => {
        assert.equal(options.method ?? 'GET', 'GET', 'preflight must not write');
        assert.equal(options.headers.Authorization, 'Bearer temporary-site-token');
        const path = new URL(url).pathname;
        appendFileSync(process.env.TEST_CALLS, JSON.stringify(path) + '\\n');
        if (path === '/repos/JasperPengC/feronavi-website') return Response.json({ permissions: { push: true } });
        if (path.endsWith('/git/ref/heads/main')) return Response.json({ object: { sha: process.env.TEST_BASE } });
        if (path === '/repos/JasperPengC/feronavi-website/commits/' + process.env.TEST_BASE + '/status') {
          return Number(process.env.TEST_STATUS) === 200
            ? Response.json({ sha: process.env.TEST_BASE, statuses: [] })
            : Response.json({ message: 'Resource not accessible by personal access token' }, { status: Number(process.env.TEST_STATUS) });
        }
        throw new Error('unexpected endpoint: ' + path);
      };
    `);
    const entry = `import { syncSites } from './scripts/release/sync-sites.mjs';
      await syncSites({ version: ${JSON.stringify(config.version)}, env: { GH_TOKEN: 'temporary-site-token' } }, 'preflight', 'website');`;
    const result = spawnSync(process.execPath, ['--import', pathToFileURL(preload).href, '--input-type=module', '-e', entry], {
      encoding: 'utf8', env: {
        PATH: process.env.PATH, TEST_BASE: config.sites.website.base,
        TEST_STATUS: String(statusCode), TEST_CALLS: calls,
      },
    });
    return { result, paths: readFileSync(calls, 'utf8').trim().split('\n').filter(Boolean).map(line => JSON.parse(line)), base: config.sites.website.base };
  }

  it('rejects a token that can write contents but cannot read private deployment statuses', () => {
    const { result } = runPreflight(403);
    expect(result.status).not.toBe(0);
    expect(result.stderr).toContain('403');
  });

  it('checks the same deployment-status endpoint on the reviewed base before publishing', () => {
    const { result, paths, base } = runPreflight(200);
    expect(result.status, result.stderr).toBe(0);
    expect(paths).toContain(`/repos/JasperPengC/feronavi-website/commits/${base}/status`);
  });
});

describe('release site publication handoff', () => {
  function runPublish(change: 'missing' | 'run' | 'commit' | 'release' | 'latest' | 'valid') {
    const directory = mkdtempSync(join(tmpdir(), 'release-site-handoff-')); temps.push(directory);
    const identity = { schema: 1, commitSha: 'a'.repeat(40), version: '0.5.0', runId: '12345', attempt: 1 };
    const url = 'https://github.com/JasperPengC/feronavi/releases/tag/v0.5.0';
    const publication = { ...identity, release: { id: 42, tag: 'v0.5.0', url } };
    if (change === 'run') publication.runId = '12344';
    if (change === 'commit') publication.commitSha = 'b'.repeat(40);
    if (change === 'release') publication.release.id = 41;
    if (change !== 'missing') writeFileSync(join(directory, 'publication.json'), JSON.stringify(publication));
    const marker = join(directory, 'git-called');
    const bin = join(directory, 'bin'); mkdirSync(bin);
    writeFileSync(join(bin, 'git'), '#!/bin/sh\nprintf invoked > "$TEST_GIT_MARKER"\nexit 1\n', { mode: 0o755 });
    const preload = join(directory, 'preload.mjs');
    writeFileSync(preload, `
      globalThis.fetch = async (url, options) => {
        if ((options.method ?? 'GET') !== 'GET') throw new Error('unexpected remote write');
        const path = new URL(url).pathname;
        if (!path.startsWith('/repos/JasperPengC/feronavi/releases/')) throw new Error('unexpected request');
        return Response.json({ id: path.endsWith('/latest') && process.env.TEST_CHANGED_LATEST === '1' ? 41 : 42,
          tag_name: 'v0.5.0', html_url: ${JSON.stringify(url)}, draft: false, prerelease: false });
      };
    `);
    const ctx = { version: '0.5.0', dir: directory, identity, env: { GH_TOKEN: 'existing-login' } };
    const entry = `import { syncSites } from './scripts/release/sync-sites.mjs';
      await syncSites(${JSON.stringify(ctx)}, 'publish', 'profile');`;
    const result = spawnSync(process.execPath, ['--import', pathToFileURL(preload).href, '--input-type=module', '-e', entry], {
      encoding: 'utf8', env: { PATH: bin, TEST_GIT_MARKER: marker, TEST_CHANGED_LATEST: change === 'latest' ? '1' : '0', RELEASE_SITES_DIR: join(directory, 'sites') },
    });
    return { result, gitCalled: existsSync(marker) };
  }

  it.each(['missing', 'run', 'commit', 'release', 'latest'] as const)('blocks site changes for %s publication completion evidence', change => {
    const { result, gitCalled } = runPublish(change);
    expect(result.status).not.toBe(0);
    expect(gitCalled, result.stderr).toBe(false);
  });

  it('allows site checkout only after matching final publication evidence and current latest', () => {
    const { result, gitCalled } = runPublish('valid');
    expect(gitCalled, result.stderr).toBe(true);
    expect(result.stderr).toContain('git operation failed');
  });
});

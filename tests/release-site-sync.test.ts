import { afterEach, describe, expect, it } from 'vitest';
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';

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

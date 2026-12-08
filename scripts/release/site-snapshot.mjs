/** Apply a reviewed public tree without embedding deleted private files in patches. */
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { copyFileSync, lstatSync, mkdirSync, readFileSync, rmSync } from 'node:fs';
import { dirname, join } from 'node:path';

export const git = (cwd, ...args) => execFileSync('git', args, { cwd, encoding: 'utf8', maxBuffer: 8 * 1024 * 1024 }).trim();
export const hash = bytes => createHash('sha256').update(bytes).digest('hex');
export function safePath(path) {
  assert.equal(typeof path, 'string', 'invalid path');
  assert(path.length > 0 && !path.startsWith('/') && !path.includes('\\') && !/[\0\r\n]/u.test(path), 'invalid path');
  assert(path.split('/').every(part => part && part !== '.' && part !== '..' && part !== '.git'), 'invalid path');
  return path;
}
export function applySnapshot(checkout, overlay, spec) {
  assert.match(spec.base, /^[a-f0-9]{40}$/u); assert.match(spec.tree, /^[a-f0-9]{40}$/u);
  assert.equal(git(checkout, 'rev-parse', 'HEAD'), spec.base, 'remote baseline changed');
  assert.equal(git(checkout, 'status', '--porcelain'), '', 'checkout must be clean');
  assert(Array.isArray(spec.files) && spec.files.length > 0, 'empty public snapshot');
  const files = new Map();
  for (const entry of spec.files) {
    safePath(entry.path); assert(!files.has(entry.path), 'duplicate path');
    assert.match(entry.sha256, /^[a-f0-9]{64}$/u); assert.equal(typeof entry.overlay, 'boolean');
    const file = join(entry.overlay ? overlay : checkout, entry.path);
    assert(lstatSync(file).isFile() && !lstatSync(file).isSymbolicLink(), 'snapshot needs ordinary files');
    assert.equal(hash(readFileSync(file)), entry.sha256, `snapshot hash mismatch: ${entry.path}`);
    files.set(entry.path, entry);
  }
  for (const path of git(checkout, 'ls-files', '-z').split('\0').filter(Boolean)) {
    safePath(path); if (!files.has(path)) rmSync(join(checkout, path));
  }
  for (const entry of files.values()) if (entry.overlay) {
    const target = join(checkout, entry.path); mkdirSync(dirname(target), { recursive: true });
    copyFileSync(join(overlay, entry.path), target);
  }
  git(checkout, 'add', '-A');
  assert.equal(git(checkout, 'write-tree'), spec.tree, 'reviewed tree mismatch');
  return spec.tree;
}

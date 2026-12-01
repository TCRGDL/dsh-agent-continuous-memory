import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { after, describe, test } from 'node:test';
import { initMemoryRepo, readIndex } from '../src/memory-repo/index.ts';

const project = resolve(import.meta.dirname, '..');
const dirs: string[] = [];
function temp(): string {
  const dir = mkdtempSync(join(tmpdir(), 'repo-lock-'));
  dirs.push(dir);
  return dir;
}
after(() => {
  for (const dir of dirs) rmSync(dir, { recursive: true, force: true });
});

function runChild(repo: string, n: string): Promise<number> {
  return new Promise((resolvePromise, reject) => {
    const child = spawn(process.execPath, [
      join(project, 'support', 'add-entry-child.ts'),
      repo,
      n,
    ], {
      cwd: project,
      stdio: 'ignore',
    });
    child.on('error', reject);
    child.on('close', (code) => resolvePromise(code ?? 1));
  });
}

describe('repository write lock', () => {
  test('two processes creating entries do not lose index updates', async () => {
    const root = temp();
    initMemoryRepo(root, 'feiyu', { now: new Date('2026-12-01T00:00:00Z') });
    const [a, b] = await Promise.all([runChild(root, 'a'), runChild(root, 'b')]);
    assert.equal(a, 0);
    assert.equal(b, 0);
    const index = readIndex(root);
    assert.equal(index.entries.length, 2);
    assert.deepEqual(index.entries.map((entry) => entry.title).sort(), ['concurrent a', 'concurrent b']);
  });
});

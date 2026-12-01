import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, describe, test } from 'node:test';
import { runRepoBackup } from '../src/memory-repo/backup-runner.ts';
import {
  createEntry,
  initMemoryRepo,
  verifyRepoArchive,
} from '../src/memory-repo/index.ts';

const dirs: string[] = [];
function temp(): string {
  const dir = mkdtempSync(join(tmpdir(), 'backup-runner-'));
  dirs.push(dir);
  return dir;
}
after(() => {
  for (const dir of dirs) rmSync(dir, { recursive: true, force: true });
});
const NOW = new Date('2026-12-02T00:00:00.000Z');

function repo(): string {
  const root = join(temp(), 'feiyu');
  initMemoryRepo(root, 'feiyu', { now: NOW });
  createEntry(root, {
    title: 'backup test',
    summary: 'backup',
    type: 'fact',
    scope: 'agent',
    body: 'backup body',
  }, NOW);
  return root;
}

describe('backup runner', () => {
  test('creates and verifies an archive outside the repository', () => {
    const root = repo();
    const out = join(temp(), 'backups');
    const result = runRepoBackup({ repoRoot: root, outDir: out, now: NOW });
    assert.equal(existsSync(result.file), true);
    assert.match(result.file, /feiyu-20261202T000000000Z\.zip$/);
    assert.equal(result.manifest_files, 5);
    assert.equal(verifyRepoArchive(result.file).valid, true);
    const latest = JSON.parse(readFileSync(join(out, 'latest-feiyu.json'), 'utf8'));
    assert.equal(latest.file, 'feiyu-20261202T000000000Z.zip');
    assert.equal(latest.files, 5);
  });

  test('if-due skips a fresh backup and runs after the interval', () => {
    const root = repo();
    const out = join(temp(), 'backups');
    const first = runRepoBackup({ repoRoot: root, outDir: out, now: NOW, ifDueHours: 24 });
    assert.equal(first.skipped, false);
    const skipped = runRepoBackup({
      repoRoot: root,
      outDir: out,
      now: new Date('2026-12-02T01:00:00.000Z'),
      ifDueHours: 24,
    });
    assert.equal(skipped.skipped, true);
    assert.equal(skipped.file, first.file);
    const due = runRepoBackup({
      repoRoot: root,
      outDir: out,
      now: new Date('2026-12-03T02:00:00.000Z'),
      ifDueHours: 24,
    });
    assert.equal(due.skipped, false);
    assert.notEqual(due.file, first.file);
  });

  test('keeps the newest N archives and never prunes before verification', () => {
    const root = repo();
    const out = join(temp(), 'backups');
    const first = runRepoBackup({ repoRoot: root, outDir: out, now: NOW, keep: 1 });
    const second = runRepoBackup({
      repoRoot: root,
      outDir: out,
      now: new Date('2026-12-03T00:00:00.000Z'),
      keep: 1,
    });
    assert.equal(existsSync(first.file), false);
    assert.equal(existsSync(second.file), true);
    assert.deepEqual(second.pruned, ['feiyu-20261202T000000000Z.zip']);
    assert.equal(verifyRepoArchive(second.file).valid, true);
  });

  test('refuses a backup directory inside the repository', () => {
    const root = repo();
    assert.throws(
      () => runRepoBackup({ repoRoot: root, outDir: join(root, 'backups'), now: NOW }),
      { name: 'SecurityError' },
    );
  });
});

import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, describe, test } from 'node:test';
import { listZipEntries } from '../src/review/zip.ts';
import {
  createEntry,
  createRepoArchive,
  readEntry,
  restoreRepoBackup,
  initMemoryRepo,
  verifyRepoArchive,
} from '../src/memory-repo/index.ts';

const dirs: string[] = [];
function temp(): string {
  const dir = mkdtempSync(join(tmpdir(), 'repo-archive-'));
  dirs.push(dir);
  return dir;
}
after(() => {
  for (const dir of dirs) rmSync(dir, { recursive: true, force: true });
});

const NOW = new Date('2026-12-01T00:00:00Z');

function repo(): string {
  const root = join(temp(), 'feiyu');
  initMemoryRepo(root, 'feiyu', { now: NOW });
  createEntry(root, {
    title: 'archive test',
    summary: 'archive test entry',
    type: 'fact',
    scope: 'agent',
    tags: ['archive'],
    body: 'archive body',
  }, NOW);
  return root;
}

describe('repository backup and export', () => {
  test('backup contains identity and contracts; export is memory-only', () => {
    const root = repo();
    const base = temp();
    const backup = join(base, 'backup.zip');
    const exported = join(base, 'export.zip');

    const backupManifest = createRepoArchive('backup', root, backup, NOW);
    assert.equal(backupManifest.source_agent_id, 'feiyu');
    assert.equal(verifyRepoArchive(backup).valid, true);
    const backupNames = listZipEntries(readFileSync(backup));
    assert.equal(backupNames.includes('repo.json'), true);
    assert.equal(backupNames.includes('contracts/strong-rules.md'), true);
    assert.equal(backupNames.includes('contracts/handbook.md'), true);
    assert.equal(backupNames.includes('index.json'), true);
    assert.equal(backupNames.some((name) => name.startsWith('entries/')), true);

    const exportManifest = createRepoArchive('export', root, exported, NOW);
    assert.equal(exportManifest.source_agent_id, 'feiyu');
    assert.equal(verifyRepoArchive(exported).valid, true);
    const report = verifyRepoArchive(exported);
    assert.equal(report.kind, 'export');
    assert.equal(report.errors.length, 0);
    const exportNames = listZipEntries(readFileSync(exported));
    assert.equal(exportNames.includes('repo.json'), false);
    assert.equal(exportNames.some((name) => name.startsWith('contracts/')), false);
    assert.equal(exportNames.includes('index.json'), true);
  });

  test('restores a backup into a new directory and preserves entries', () => {
    const root = repo();
    const base = temp();
    const backup = join(base, 'backup.zip');
    const target = join(base, 'restored');
    createRepoArchive('backup', root, backup, NOW);
    const result = restoreRepoBackup(backup, target, NOW);
    assert.equal(result.agent_id, 'feiyu');
    assert.equal(result.files, 5);
    const id = JSON.parse(readFileSync(join(root, 'index.json'), 'utf8')).entries[0].id as string;
    assert.equal(readEntry(target, id).body, 'archive body');
    assert.throws(() => restoreRepoBackup(backup, target, NOW), { name: 'ValidationError' });
  });

  test('restore rejects an export and a tampered backup', () => {
    const root = repo();
    const base = temp();
    const exported = join(base, 'export.zip');
    const backup = join(base, 'backup.zip');
    createRepoArchive('export', root, exported, NOW);
    assert.throws(() => restoreRepoBackup(exported, join(base, 'from-export'), NOW), { name: 'ValidationError' });
    createRepoArchive('backup', root, backup, NOW);
    const bytes = readFileSync(backup);
    const marker = bytes.indexOf(Buffer.from('archive body'));
    bytes[marker] = 0x42;
    writeFileSync(backup, bytes);
    assert.throws(() => restoreRepoBackup(backup, join(base, 'from-bad'), NOW), { name: 'IntegrityError' });
  });

  test('backup carries workspace files and export does not', () => {
    const root = repo();
    mkdirSync(join(root, 'workspace', 'skills'), { recursive: true });
    writeFileSync(join(root, 'workspace', 'skills', 'lesson.md'), 'workspace lesson');
    const base = temp();
    const backup = join(base, 'backup.zip');
    const exported = join(base, 'export.zip');
    createRepoArchive('backup', root, backup, NOW);
    assert.equal(verifyRepoArchive(backup).valid, true);
    const names = listZipEntries(readFileSync(backup));
    assert.equal(names.includes('workspace/skills/lesson.md'), true);
    const restored = join(base, 'restored');
    restoreRepoBackup(backup, restored, NOW);
    assert.equal(readFileSync(join(restored, 'workspace', 'skills', 'lesson.md'), 'utf8'), 'workspace lesson');
    createRepoArchive('export', root, exported, NOW);
    assert.equal(verifyRepoArchive(exported).valid, true);
    assert.equal(listZipEntries(readFileSync(exported)).some((name) => name.startsWith('workspace/')), false);
  });

  test('verify detects tampered bytes', () => {
    const root = repo();
    const out = join(temp(), 'backup.zip');
    createRepoArchive('backup', root, out, NOW);
    const bytes = readFileSync(out);
    const marker = bytes.indexOf(Buffer.from('archive body'));
    assert.notEqual(marker, -1);
    bytes[marker] = 0x41;
    writeFileSync(out, bytes);
    const report = verifyRepoArchive(out);
    assert.equal(report.valid, false);
    assert.equal(report.errors.length > 0, true);
  });

});

import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, describe, test } from 'node:test';
import { listZipEntries } from '../src/review/zip.ts';
import {
  createEntry,
  createRepoArchive,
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

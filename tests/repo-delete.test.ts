import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, describe, test } from 'node:test';
import {
  checkRepo,
  compactTombstones,
  createEntry,
  createRepoArchive,
  deleteEntry,
  gcTombstonedEntries,
  initMemoryRepo,
  readEntry,
  readIndex,
  readTombstones,
  restoreRepoBackup,
  scanEntries,
  verifyRepoArchive,
} from '../src/memory-repo/index.ts';

const dirs: string[] = [];
function temp(): string {
  const dir = mkdtempSync(join(tmpdir(), 'repo-delete-'));
  dirs.push(dir);
  return dir;
}
after(() => {
  for (const dir of dirs) rmSync(dir, { recursive: true, force: true });
});
const NOW = new Date('2026-12-02T00:00:00Z');

function setup(): { root: string; id: string } {
  const root = join(temp(), 'feiyu');
  initMemoryRepo(root, 'feiyu', { now: NOW });
  const entry = createEntry(root, {
    title: 'to delete',
    summary: 'delete me',
    type: 'fact',
    scope: 'agent',
    body: 'delete body',
  }, NOW);
  return { root, id: entry.meta.id };
}

describe('Entry deletion tombstones', () => {
  test('delete writes a tombstone, removes the Entry and index row', () => {
    const { root, id } = setup();
    const tombstone = deleteEntry(root, id, NOW);
    assert.equal(tombstone.id, id);
    assert.equal(existsSync(join(root, 'tombstones', `${id}.json`)), true);
    const tombstones = readTombstones(root);
    assert.equal(tombstones.length, 1);
    assert.equal(tombstones[0]!.epoch, 1);
    assert.equal(JSON.parse(readFileSync(join(root, 'repo.json'), 'utf8')).death_epoch, 1);
    assert.equal(scanEntries(root).length, 0);
    assert.equal(readIndex(root).entries.length, 0);
    assert.throws(() => readEntry(root, id), { name: 'NotFoundError' });
    assert.throws(
      () => createEntry(root, {
        id,
        title: 'resurrected',
        summary: 'must fail',
        type: 'fact',
        scope: 'agent',
        body: 'no',
      }, NOW),
      { name: 'ValidationError' },
    );
  });

  test('compacting tombstones keeps deletion authority in one ledger', () => {
    const { root, id } = setup();
    deleteEntry(root, id, NOW);
    assert.equal(existsSync(join(root, 'tombstones', `${id}.json`)), true);
    assert.deepEqual(compactTombstones(root), { moved: 1, ledger: 1 });
    assert.equal(existsSync(join(root, 'tombstones', `${id}.json`)), false);
    assert.equal(existsSync(join(root, 'tombstones', 'ledger.jsonl')), true);
    assert.equal(readTombstones(root).length, 1);
    assert.equal(scanEntries(root).length, 0);
    assert.equal(checkRepo(root).valid, true);
    assert.throws(
      () => createEntry(root, {
        id,
        title: 'resurrected',
        summary: 'must fail',
        type: 'fact',
        scope: 'agent',
        body: 'no',
      }, NOW),
      { name: 'ValidationError' },
    );
    const base = temp();
    const backup = join(base, 'after-compact.zip');
    createRepoArchive('backup', root, backup, NOW);
    assert.equal(verifyRepoArchive(backup).valid, true);
    const restored = join(base, 'restored');
    restoreRepoBackup(backup, restored, { currentRoot: root });
    assert.equal(readTombstones(restored).length, 1);
    assert.throws(() => readEntry(restored, id), { name: 'NotFoundError' });
  });

  test('restoring an old backup cannot resurrect a currently deleted Entry', () => {
    const { root, id } = setup();
    const base = temp();
    const oldBackup = join(base, 'before-delete.zip');
    createRepoArchive('backup', root, oldBackup, NOW);
    deleteEntry(root, id, NOW);
    const restored = join(base, 'restored');
    restoreRepoBackup(oldBackup, restored, { currentRoot: root });
    assert.equal(readTombstones(restored).length, 1);
    assert.equal(scanEntries(restored).length, 0);
    assert.throws(() => readEntry(restored, id), { name: 'NotFoundError' });
    assert.equal(JSON.parse(readFileSync(join(restored, 'repo.json'), 'utf8')).death_epoch, 1);
  });

  test('gc removes a ghost Entry left after a crash', () => {
    const { root, id } = setup();
    const file = join(root, 'entries', 'agent', `${id}.md`);
    const original = readFileSync(file);
    deleteEntry(root, id, NOW);
    writeFileSync(file, original);
    assert.equal(scanEntries(root).length, 0);
    assert.deepEqual(gcTombstonedEntries(root), [id]);
    assert.equal(existsSync(file), false);
    assert.equal(scanEntries(root).length, 0);
  });

  test('backup and restore preserve deletion history', () => {
    const { root, id } = setup();
    deleteEntry(root, id, NOW);
    const base = temp();
    const backup = join(base, 'backup.zip');
    createRepoArchive('backup', root, backup, NOW);
    const restored = join(base, 'restored');
    restoreRepoBackup(backup, restored, NOW);
    assert.equal(readTombstones(restored).length, 1);
    assert.equal(scanEntries(restored).length, 0);
    assert.throws(() => readEntry(restored, id), { name: 'NotFoundError' });
  });
});

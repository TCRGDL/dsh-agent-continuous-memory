import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, describe, test } from 'node:test';
import {
  createEntry,
  createRepoArchive,
  deleteEntry,
  initMemoryRepo,
  readEntry,
  readIndex,
  readTombstones,
  restoreRepoBackup,
  scanEntries,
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
    assert.equal(readTombstones(root).length, 1);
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

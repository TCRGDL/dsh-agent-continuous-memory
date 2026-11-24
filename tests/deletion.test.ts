import assert from 'node:assert/strict';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  renameSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, describe, test } from 'node:test';
import { MemoryService } from '../src/core/memory-service.ts';
import { testService } from '../support/service-fixture.ts';
import { agentIndexPath } from '../src/core/paths.ts';
import { rebuildIndex } from '../src/indexing/indexer.ts';
import {
  markIndexed,
  readDeletionJournal,
  recoverDeletions,
  stageDeletion,
} from '../src/storage/deletion.ts';

const dirs: string[] = [];

function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'acm-delete-'));
  dirs.push(dir);
  return dir;
}

after(() => {
  for (const dir of dirs) rmSync(dir, { recursive: true, force: true });
});

function setup(): { root: string; service: MemoryService; memoryId: string; filePath: string } {
  const root = tempDir();
  const service = testService({ root, agentId: 'agent_a' });
  const card = service.create({
    contentClass: 'distilled',
    kind: 'fact',
    title: 'disposable',
    sourceId: 'c',
    body: 'x',
  });
  return { root, service, memoryId: card.meta.id, filePath: card.filePath };
}

describe('quarantine deletion', () => {
  test('a normal delete leaves no quarantine file and no journal entry', () => {
    const { service, memoryId, filePath } = setup();

    service.remove(memoryId);

    assert.equal(existsSync(filePath), false);
    assert.equal(service.list().length, 0);
    assert.deepEqual(service.pendingDeletions(), []);
    const quarantine = service.store.quarantineDirPath(false);
    assert.equal(quarantine === null || readdirSync(quarantine).length === 0, true);
    assert.equal(service.reindex().entries.length, 0);
  });

  test('a failed v2 index commit preserves pending evidence instead of restoring', () => {
    const { root, service, memoryId, filePath } = setup();
    const indexPath = agentIndexPath(root, 'agent_a');
    rmSync(indexPath);
    mkdirSync(indexPath); // makes the atomic rename fail

    assert.throws(
      () => service.remove(memoryId),
      (error: NodeJS.ErrnoException) => error.code === 'EPERM' || error.code === 'EISDIR',
    );

    assert.equal(existsSync(filePath), false);
    assert.equal(existsSync(join(root, 'agents', 'agent_a', 'deletion-journal.json')), true);
    assert.equal(existsSync(join(root, 'agents', 'agent_a', 'deletion-active.json')), true);
    assert.equal(existsSync(join(root, 'tombstones.jsonl')), false);
  });

  test('recovery restores a deletion that was interrupted before the index commit', () => {
    const { service, memoryId, filePath } = setup();

    stageDeletion(service.store, memoryId); // simulate a crash right after staging
    assert.equal(existsSync(filePath), false);

    const report = recoverDeletions(service.store);

    assert.deepEqual(report.restored, [memoryId]);
    assert.equal(existsSync(filePath), true);
    assert.deepEqual(readDeletionJournal(service.store), []);
  });

  test('recovery keeps the quarantine file when the original path is occupied', () => {
    const { service, memoryId, filePath } = setup();

    const staged = stageDeletion(service.store, memoryId);
    writeFileSync(filePath, 'someone else wrote here', 'utf8'); // occupy the name

    const report = recoverDeletions(service.store);

    assert.equal(report.restored.length, 0);
    assert.equal(report.needsAttention.length, 1);
    assert.equal(readFileSync(filePath, 'utf8'), 'someone else wrote here');
    assert.equal(existsSync(staged.quarantinePath), true);
    assert.equal(readDeletionJournal(service.store).length, 1);
  });

  test('recovery purges an already-indexed deletion', () => {
    const { service, memoryId } = setup();

    const staged = stageDeletion(service.store, memoryId);
    markIndexed(service.store, staged.record.txid, memoryId);

    const report = recoverDeletions(service.store);

    assert.deepEqual(report.purged, [memoryId]);
    assert.equal(existsSync(staged.quarantinePath), false);
    assert.deepEqual(readDeletionJournal(service.store), []);
  });

  test('recovery refuses to purge a quarantined file whose identity changed', () => {
    const { service, memoryId } = setup();

    const staged = stageDeletion(service.store, memoryId);
    markIndexed(service.store, staged.record.txid, memoryId);

    // Replace the quarantined file with a different one, parking the original
    // first so its inode stays allocated (Linux may otherwise reuse the number).
    const parked = `${staged.quarantinePath}.parked`;
    renameSync(staged.quarantinePath, parked);
    writeFileSync(staged.quarantinePath, 'imposter', 'utf8');

    const report = recoverDeletions(service.store);

    assert.equal(report.purged.length, 0);
    assert.equal(report.needsAttention.length, 1);
    assert.equal(readFileSync(staged.quarantinePath, 'utf8'), 'imposter');
    assert.equal(readDeletionJournal(service.store).length, 1);
  });

  test('an indexed deletion is reported as pending until it is purged', () => {
    const { service, memoryId } = setup();

    const staged = stageDeletion(service.store, memoryId);
    markIndexed(service.store, staged.record.txid, memoryId);

    const pending = service.pendingDeletions();
    assert.equal(pending.length, 1);
    assert.equal(pending[0]!.memoryId, memoryId);
    assert.equal(pending[0]!.phase, 'indexed');
  });

  test('quarantined files never appear in scan, list or the index', () => {
    const { service, memoryId } = setup();
    const quarantine = service.store.quarantineDirPath(true);
    assert.ok(quarantine);

    const staged = stageDeletion(service.store, memoryId);
    assert.equal(existsSync(staged.quarantinePath), true);

    // Store-level view: a live staged transaction would be recovered by the
    // service layer, which is correct — here we only prove the scan ignores
    // quarantine/.
    assert.equal(service.store.list().length, 0);
    assert.equal(service.store.scan().records.length, 0);
    assert.equal(rebuildIndex(service.store).entries.length, 0);
    assert.equal(readdirSync(quarantine).length, 1, 'the file is still in quarantine');
  });
});

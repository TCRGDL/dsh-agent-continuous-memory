import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, describe, test } from 'node:test';
import { AgentLock } from '../src/core/lock.ts';
import { MemoryService } from '../src/core/memory-service.ts';
import { readDeletionJournal, stageDeletion } from '../src/storage/deletion.ts';
import { agentIndexPath } from '../src/core/paths.ts';
import { testService } from '../support/service-fixture.ts';
import { testFsOps } from '../support/fsops-fixture.ts';
const dirs: string[] = [];

function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'acm-recovery-lock-'));
  dirs.push(dir);
  return dir;
}

after(() => {
  for (const dir of dirs) rmSync(dir, { recursive: true, force: true });
});

function stagedFixture() {
  const root = tempDir();
  const writer = testService({ root, agentId: 'agent_a' });
  writer.init();
  const card = writer.create({
    contentClass: 'distilled',
    kind: 'event',
    title: 'staged card',
    body: 'body',
  });
  const lock = AgentLock.acquire(root);
  const staged = stageDeletion(writer.store, card.meta.id);
  lock.release();
  return { root, card, staged, store: writer.store };
}

describe('recovery and index persistence require the root lock', () => {
  test('recover_deletions_requires_root_lock', () => {
    const f = stagedFixture();
    const reader = new MemoryService({ root: f.root, agentId: 'agent_a' });
    assert.throws(() => reader.recoverDeletions(), { name: 'LockError' });
  });

  test('read_does_not_mutate_pending_deletion_journal_without_lock', () => {
    const f = stagedFixture();
    const before = readDeletionJournal(f.store) ;
    const reader = new MemoryService({ root: f.root, agentId: 'agent_a' });
    assert.throws(() => reader.read(f.card.meta.id), { name: 'RecoveryIncompleteError' });
    assert.equal(existsSync(f.staged.quarantinePath), true);
    const after = readDeletionJournal(f.store);
    assert.equal(after.length, before.length);
  });

  test('list_does_not_restore_quarantined_card_without_lock', () => {
    const f = stagedFixture();
    const reader = new MemoryService({ root: f.root, agentId: 'agent_a' });
    assert.throws(() => reader.list(), { name: 'RecoveryIncompleteError' });
    assert.equal(existsSync(f.staged.quarantinePath), true);
    assert.equal(existsSync(f.staged.originalPath), false);
  });

  test('reindex_requires_root_lock', () => {
    const root = tempDir();
    const writer = testService({ root, agentId: 'agent_a' });
    writer.init();
    const reader = new MemoryService({ root, agentId: 'agent_a', fsOps: testFsOps });
    assert.throws(() => reader.reindex(), { name: 'LockError' });
  });

  test('search_does_not_persist_rebuilt_index_without_lock', () => {
    const root = tempDir();
    const writer = testService({ root, agentId: 'agent_a' });
    writer.init();
    writer.create({ contentClass: 'distilled', kind: 'event', title: 'search me', body: 'needle' });
    rmSync(agentIndexPath(root, 'agent_a'), { force: true });
    const reader = new MemoryService({ root, agentId: 'agent_a', fsOps: testFsOps });
    const hits = reader.search('needle');
    assert.equal(hits.length, 1);
    assert.equal(existsSync(agentIndexPath(root, 'agent_a')), false);
  });

  test('recovery_with_valid_root_lock_restores_pending_deletion', () => {
    const f = stagedFixture();
    const lock = AgentLock.acquire(f.root);
    try {
      const reader = new MemoryService({ root: f.root, agentId: 'agent_a', lock, fsOps: testFsOps });
      const record = reader.read(f.card.meta.id);
      assert.equal(record.meta.id, f.card.meta.id);
      assert.equal(existsSync(f.staged.quarantinePath), false);
      assert.equal(existsSync(f.staged.originalPath), true);
    } finally {
      lock.release();
    }
  });

  test('search_with_valid_lock_can_refresh_index', () => {
    const root = tempDir();
    const writer = testService({ root, agentId: 'agent_a' });
    writer.init();
    writer.create({ contentClass: 'distilled', kind: 'event', title: 'needle card', body: 'needle' });
    rmSync(agentIndexPath(root, 'agent_a'), { force: true });
    const lock = AgentLock.acquire(root);
    try {
      const reader = new MemoryService({ root, agentId: 'agent_a', lock });
      assert.equal(reader.search('needle').length, 1);
      assert.equal(existsSync(agentIndexPath(root, 'agent_a')), true);
    } finally {
      lock.release();
    }
  });
});
  test('public_search_without_lock_does_not_persist_index', () => {
    const root = tempDir();
    const writer = testService({ root, agentId: 'agent_a' });
    writer.init();
    writer.create({ contentClass: 'distilled', kind: 'event', title: 'needle', body: 'needle' });
    rmSync(agentIndexPath(root, 'agent_a'), { force: true });
    const reader = new MemoryService({ root, agentId: 'agent_a', fsOps: testFsOps });
    assert.equal(reader.search('needle').length, 1);
    assert.equal(existsSync(agentIndexPath(root, 'agent_a')), false);
  });

  test('memory_service_reindex_with_valid_root_lock_persists_index', () => {
    const root = tempDir();
    const writer = testService({ root, agentId: 'agent_a' });
    writer.init();
    writer.create({ contentClass: 'distilled', kind: 'event', title: 'reindex', body: 'body' });
    rmSync(agentIndexPath(root, 'agent_a'), { force: true });
    const lock = AgentLock.acquire(root);
    try {
      const reader = new MemoryService({ root, agentId: 'agent_a', lock });
      const index = reader.reindex();
      assert.equal(index.entries.length, 1);
      assert.equal(existsSync(agentIndexPath(root, 'agent_a')), true);
    } finally {
      lock.release();
    }
  });


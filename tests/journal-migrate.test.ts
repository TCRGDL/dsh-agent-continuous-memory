import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, describe, test } from 'node:test';
import { AgentLock } from '../src/core/lock.ts';
import { testService } from '../support/service-fixture.ts';
import { stageDeletion, markIndexed } from '../src/storage/deletion.ts';
import { migrateJournalV1 } from '../src/storage/deletion-journal-migrate.ts';
import { readJournalFileAny } from '../src/storage/deletion-journal-v2.ts';
import { LegacyIndexedUnprovableError } from '../src/core/errors.ts';

const dirs: string[] = [];
function temp(): string {
  const dir = mkdtempSync(join(tmpdir(), 'acm-migrate-'));
  dirs.push(dir);
  return dir;
}
after(() => {
  for (const dir of dirs) rmSync(dir, { recursive: true, force: true });
});

function journalPath(root: string): string {
  return join(root, 'agents', 'agent_a', 'deletion-journal.json');
}

describe('journal v1 migration', () => {
  test('empty v1 array migrates to empty v2 envelope', () => {
    const root = temp();
    const service = testService({ root, agentId: 'agent_a' });
    service.init();
    writeFileSync(journalPath(root), '[]\n');
    const lock = AgentLock.acquire(root);
    try {
      assert.equal(migrateJournalV1(service.store), 'empty');
      const shape = readJournalFileAny(journalPath(root), 'agent_a', service.store.fsOps);
      assert.equal(shape?.kind, 'v2');
      if (shape?.kind === 'v2') assert.equal(shape.value.records.length, 0);
    } finally {
      lock.release();
    }
  });

  test('single staged Q-present migrates to quarantined with marker', () => {
    const root = temp();
    const service = testService({ root, agentId: 'agent_a' });
    service.init();
    const card = service.create({ contentClass: 'distilled', kind: 'event', title: 'x', body: 'x' });
    const staged = stageDeletion(service.store, card.meta.id);
    assert.equal(existsSync(staged.quarantinePath), true);
    const lock = AgentLock.acquire(root);
    try {
      assert.equal(migrateJournalV1(service.store), 'staged');
      const shape = readJournalFileAny(journalPath(root), 'agent_a', service.store.fsOps);
      assert.equal(shape?.kind, 'v2');
      if (shape?.kind === 'v2') {
        assert.equal(shape.value.records[0]?.phase, 'quarantined');
        assert.equal(shape.value.records[0]?.quarantined_at, shape.value.records[0]?.prepared_at);
      }
      assert.equal(existsSync(join(root, 'agents', 'agent_a', 'deletion-active.json')), true);
      // Migration must not restore/purge.
      assert.equal(existsSync(card.filePath), false);
      assert.equal(existsSync(staged.quarantinePath), true);
    } finally {
      lock.release();
    }
  });

  test('legacy indexed remains unprovable and untouched', () => {
    const root = temp();
    const service = testService({ root, agentId: 'agent_a' });
    service.init();
    const card = service.create({ contentClass: 'distilled', kind: 'event', title: 'x', body: 'x' });
    const staged = stageDeletion(service.store, card.meta.id);
    markIndexed(service.store, staged.record.txid, card.meta.id);
    const before = readFileSync(journalPath(root));
    const lock = AgentLock.acquire(root);
    try {
      assert.throws(() => migrateJournalV1(service.store), LegacyIndexedUnprovableError);
      assert.deepEqual(readFileSync(journalPath(root)), before);
      assert.equal(existsSync(join(root, 'agents', 'agent_a', 'deletion-active.json')), false);
    } finally {
      lock.release();
    }
  });
});

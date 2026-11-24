import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, describe, test } from 'node:test';
import { AgentLock } from '../src/core/lock.ts';
import { testService } from '../support/service-fixture.ts';
import { stageDeletion } from '../src/storage/deletion.ts';
import { migrateJournalV1 } from '../src/storage/deletion-journal-migrate.ts';
import { readJournalFileAny } from '../src/storage/deletion-journal-v2.ts';

const dirs: string[] = [];
function temp(): string {
  const dir = mkdtempSync(join(tmpdir(), 'acm-migrate2-'));
  dirs.push(dir);
  return dir;
}
after(() => {
  for (const dir of dirs) rmSync(dir, { recursive: true, force: true });
});

function journalPath(root: string): string {
  return join(root, 'agents', 'agent_a', 'deletion-journal.json');
}

describe('journal v1 migration cases', () => {
  test('single staged O-present migrates to prepared', () => {
    const root = temp();
    const service = testService({ root, agentId: 'agent_a' });
    service.init();
    const card = service.create({ contentClass: 'distilled', kind: 'event', title: 'x', body: 'x' });
    const staged = stageDeletion(service.store, card.meta.id);
    renameSync(staged.quarantinePath, card.filePath);
    assert.equal(existsSync(staged.quarantinePath), false);
    const lock = AgentLock.acquire(root);
    try {
      assert.equal(migrateJournalV1(service.store), 'staged');
      const shape = readJournalFileAny(journalPath(root), 'agent_a', service.store.fsOps);
      assert.equal(shape?.kind, 'v2');
      if (shape?.kind === 'v2') {
        assert.equal(shape.value.records[0]?.phase, 'prepared');
        assert.equal(shape.value.records[0]?.quarantined_at, null);
      }
      assert.equal(existsSync(card.filePath), true);
    } finally {
      lock.release();
    }
  });

  test('multiple legacy records are blocked without choosing one', () => {
    const root = temp();
    const service = testService({ root, agentId: 'agent_a' });
    service.init();
    const card = service.create({ contentClass: 'distilled', kind: 'event', title: 'x', body: 'x' });
    const staged = stageDeletion(service.store, card.meta.id);
    const one = JSON.parse(readFileSync(journalPath(root), 'utf8')) as unknown[];
    writeFileSync(journalPath(root), JSON.stringify([...one, ...one]));
    const lock = AgentLock.acquire(root);
    try {
      assert.throws(() => migrateJournalV1(service.store));
    } finally {
      lock.release();
    }
    assert.equal(existsSync(staged.quarantinePath), true);
  });
});

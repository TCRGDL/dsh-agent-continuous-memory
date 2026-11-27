import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, describe, test } from 'node:test';
import { testService } from '../support/service-fixture.ts';
import { readJournalFileAny } from '../src/storage/deletion-journal-v2.ts';
import { readTombstoneSource } from '../src/storage/tombstone-ledger.ts';
import { collectPendingTxids } from '../src/storage/deletion-v2.ts';
import { writeDeletionMarker } from '../src/storage/deletion-marker.ts';
import { RecoveryIncompleteError } from '../src/core/errors.ts';
import { createFaultFsOps } from '../src/core/fsops.ts';
import { testFsOps } from '../support/fsops-fixture.ts';
const dirs: string[] = [];
function temp(): string {
  const dir = mkdtempSync(join(tmpdir(), 'acm-del-v2-'));
  dirs.push(dir);
  return dir;
}
after(() => {
  for (const dir of dirs) rmSync(dir, { recursive: true, force: true });
});

describe('normal v2 deletion', () => {
  test('remove commits tombstone, index high-water and clears evidence', () => {
    const root = temp();
    const service = testService({ root, agentId: 'agent_a' });
    service.init();
    const a = service.create({ contentClass: 'distilled', kind: 'event', title: 'a', body: 'a' });
    service.remove(a.meta.id);
    assert.equal(existsSync(a.filePath), false);
    assert.equal(existsSync(join(root, 'agents', 'agent_a', 'deletion-journal.json')), false);
    assert.equal(existsSync(join(root, 'agents', 'agent_a', 'deletion-active.json')), false);
    const ledger = readTombstoneSource(root);
    assert.equal(ledger.ledger.records.length, 1);
    assert.equal(ledger.ledger.records[0]?.deletion_commit_seq, 1);
    const index = JSON.parse(readFileSync(join(root, 'agents', 'agent_a', 'index.json'), 'utf8'));
    assert.equal(index.version, 2);
    assert.equal(index.deletion_commit_seq, 1);
    assert.equal(index.last_committed_transaction_id, ledger.ledger.records[0]?.txid);
    const b = service.create({ contentClass: 'distilled', kind: 'event', title: 'b', body: 'b' });
    service.remove(b.meta.id);
    assert.equal(readTombstoneSource(root).ledger.records[1]?.deletion_commit_seq, 2);
  });

  test('v2 pending journal blocks normal remove and reads', () => {
    const root = temp();
    const base = testService({ root, agentId: 'agent_a' });
    base.init();
    const card = base.create({ contentClass: 'distilled', kind: 'event', title: 'a', body: 'a' });
    const ops = createFaultFsOps(testFsOps, [{ op: 'rename', at: 3 }]);
    const service = testService({ root, agentId: 'agent_a', fsOps: ops });
    assert.throws(() => service.remove(card.meta.id));
    const journal = readJournalFileAny(
      join(root, 'agents', 'agent_a', 'deletion-journal.json'),
      'agent_a',
      base.store.fsOps,
    );
    assert.equal(journal?.kind, 'v2');
    const recovered = testService({ root, agentId: 'agent_a' });
    recovered.remove(card.meta.id);
    assert.equal(existsSync(card.filePath), false);
    assert.equal(existsSync(join(root, 'tombstones.jsonl')), true);
    assert.equal(existsSync(join(root, 'agents', 'agent_a', 'deletion-journal.json')), false);
    assert.equal(existsSync(join(root, 'agents', 'agent_a', 'deletion-active.json')), false);
  });


  test('re-deleting a memory that already has a Tombstone is refused without touching evidence', () => {
    const root = temp();
    const service = testService({ root, agentId: 'agent_a' });
    service.init();
    const card = service.create({ contentClass: 'distilled', kind: 'event', title: 'x', body: 'x' });
    service.remove(card.meta.id);
    const t = join(root, 'tombstones.jsonl');
    const idx = join(root, 'agents', 'agent_a', 'index.json');
    const j = join(root, 'agents', 'agent_a', 'deletion-journal.json');
    const m = join(root, 'agents', 'agent_a', 'deletion-active.json');
    const q = join(root, 'agents', 'agent_a', 'quarantine');
    const tombBefore = readFileSync(t);
    const indexBefore = readFileSync(idx);
    assert.equal(existsSync(j), false);
    assert.equal(existsSync(m), false);
    assert.equal(existsSync(card.filePath), false);
    assert.deepEqual(readdirSync(q), []);

    assert.throws(() => service.remove(card.meta.id));

    assert.deepEqual(readFileSync(t), tombBefore);
    assert.deepEqual(readFileSync(idx), indexBefore);
    assert.equal(existsSync(j), false);
    assert.equal(existsSync(m), false);
    assert.equal(existsSync(card.filePath), false);
    assert.deepEqual(readdirSync(q), []);
  });

});

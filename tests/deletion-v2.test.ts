import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, describe, test } from 'node:test';
import { testService } from '../support/service-fixture.ts';
import { readJournalFileAny } from '../src/storage/deletion-journal-v2.ts';
import { readTombstoneSource } from '../src/storage/tombstone-ledger.ts';
import { collectPendingTxids } from '../src/storage/deletion-v2.ts';
import { writeDeletionMarker } from '../src/storage/deletion-marker.ts';
import { RecoveryIncompleteError } from '../src/core/errors.ts';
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
    const service = testService({ root, agentId: 'agent_a' });
    service.init();
    const card = service.create({ contentClass: 'distilled', kind: 'event', title: 'a', body: 'a' });
    const indexPath = join(root, 'agents', 'agent_a', 'index.json');
    rmSync(indexPath);
    mkdirSync(indexPath); // force the v2 index commit to fail after quarantine

    assert.throws(() => service.remove(card.meta.id));
    const journal = readJournalFileAny(
      join(root, 'agents', 'agent_a', 'deletion-journal.json'),
      'agent_a',
      service.store.fsOps,
    );
    assert.equal(journal?.kind, 'v2');
    assert.throws(() => service.remove(card.meta.id), RecoveryIncompleteError);
  });
});

import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, describe, test } from 'node:test';
import { testService } from '../support/service-fixture.ts';
import { readTombstoneSource } from '../src/storage/tombstone-ledger.ts';
import { readDeletionMarker, writeDeletionMarker } from '../src/storage/deletion-marker.ts';

const dirs: string[] = [];
function temp(): string {
  const dir = mkdtempSync(join(tmpdir(), 'acm-multi-del-'));
  dirs.push(dir);
  return dir;
}
after(() => {
  for (const dir of dirs) rmSync(dir, { recursive: true, force: true });
});

describe('multi-Agent deletion preflight', () => {
  test('seq is per-Agent across interleaved deletes', () => {
    const root = temp();
    const a = testService({ root, agentId: 'agent_a' });
    const b = testService({ root, agentId: 'agent_b' });
    a.init();
    b.init();
    const a1 = a.create({ contentClass: 'distilled', kind: 'event', title: 'a1', body: 'a' });
    const b1 = b.create({ contentClass: 'distilled', kind: 'event', title: 'b1', body: 'b' });
    const a2 = a.create({ contentClass: 'distilled', kind: 'event', title: 'a2', body: 'a' });
    a.remove(a1.meta.id);
    b.remove(b1.meta.id);
    a.remove(a2.meta.id);
    const ledger = readTombstoneSource(root).ledger;
    assert.deepEqual(
      ledger.records.filter((row) => row.agent_id === 'agent_a').map((row) => row.deletion_commit_seq),
      [1, 2],
    );
    assert.deepEqual(
      ledger.records.filter((row) => row.agent_id === 'agent_b').map((row) => row.deletion_commit_seq),
      [1],
    );
  });

  test('other Agent marker does not block a delete, but is scanned', () => {
    const root = temp();
    const a = testService({ root, agentId: 'agent_a' });
    const b = testService({ root, agentId: 'agent_b' });
    a.init();
    b.init();
    writeDeletionMarker(b.store, join(root, 'agents', 'agent_b', 'deletion-active.json'), {
      format: 'agentmemory-deletion-active',
      format_version: 1,
      agent_id: 'agent_b',
      txid: 'del-other-00000001',
      phase: 'prepared',
      nonce: '0123456789abcdef',
      updated_at: '2026-11-16T00:00:00.000Z',
    });
    assert.equal(
      readDeletionMarker(join(root, 'agents', 'agent_b', 'deletion-active.json'), 'agent_b', b.store.fsOps)?.txid,
      'del-other-00000001',
    );
    const card = a.create({ contentClass: 'distilled', kind: 'event', title: 'a', body: 'a' });
    a.remove(card.meta.id);
    assert.equal(readTombstoneSource(root).ledger.records.length, 1);
  });
});

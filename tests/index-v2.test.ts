import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, describe, test } from 'node:test';
import { AgentLock } from '../src/core/lock.ts';
import { rebuildIndexV2 } from '../src/indexing/indexer.ts';
import { agentIndexPath } from '../src/core/paths.ts';
import { testService } from '../support/service-fixture.ts';
import { parseTombstoneLedger } from '../src/storage/tombstone-ledger.ts';
import {
  buildIndexV2,
  highWaterFromLedger,
  parseIndexV2,
  readIndexV2,
  writeIndexV2,
} from '../src/indexing/index-v2.ts';

const dirs: string[] = [];
function temp(): string {
  const dir = mkdtempSync(join(tmpdir(), 'acm-index-v2-'));
  dirs.push(dir);
  return dir;
}
after(() => {
  for (const dir of dirs) rmSync(dir, { recursive: true, force: true });
});

function line(agent: string, memory: string, txid: string, seq: number): string {
  return JSON.stringify({
    format: 'agentmemory-tombstone',
    format_version: 1,
    agent_id: agent,
    memory_id: memory,
    txid,
    deletion_commit_seq: seq,
    deleted_at: '2026-11-16T00:00:00.000Z',
    source_sha256: '0'.repeat(64),
    source_bytes: 912,
    source_persona_id: 'main',
  }) + '\n';
}

describe('index v2', () => {
  test('high-water is per-Agent and ignores other Agents', () => {
    const ledger = parseTombstoneLedger(
      Buffer.from(
        line('agent_a', 'mem-20261116-000000-aaaaaa', 'del-1-00000001', 1) +
          line('agent_b', 'mem-20261116-000000-bbbbbb', 'del-2-00000001', 1) +
          line('agent_b', 'mem-20261116-000000-cccccc', 'del-2-00000002', 2) +
          line('agent_a', 'mem-20261116-000000-dddddd', 'del-1-00000002', 2),
      ),
    );
    assert.deepEqual(highWaterFromLedger(ledger, 'agent_a'), {
      seq: 2,
      lastTxid: 'del-1-00000002',
    });
    assert.deepEqual(highWaterFromLedger(ledger, 'agent_b'), {
      seq: 2,
      lastTxid: 'del-2-00000002',
    });
  });

  test('strict parser validates fields and seq/last relation', () => {
    const index = {
      version: 2,
      agentId: 'agent_a',
      generatedAt: '2026-11-16T00:00:00.000Z',
      last_committed_transaction_id: null,
      deletion_commit_seq: 0,
      entries: [],
    };
    assert.deepEqual(parseIndexV2(JSON.stringify(index), 'agent_a'), index);
    const bad = [
      { ...index, version: 1 },
      { ...index, agentId: 'agent_b' },
      { ...index, deletion_commit_seq: 1 },
      { ...index, last_committed_transaction_id: 'del-1-00000001' },
      { ...index, generatedAt: 'no' },
      { ...index, extra: true },
    ];
    for (const value of bad) assert.throws(() => parseIndexV2(JSON.stringify(value), 'agent_a'));
  });

  test('write/read round-trips after no-pending rebuild', () => {
    const root = temp();
    const service = testService({ root, agentId: 'agent_a' });
    service.init();
    service.create({ contentClass: 'distilled', kind: 'event', title: 'card', body: 'body' });
    const lock = AgentLock.acquire(root);
    try {
      const scan = service.store.scan();
      const index = buildIndexV2(service.store, scan.records, { seq: 0, lastTxid: null });
      writeIndexV2(service.store, index);
      assert.deepEqual(readIndexV2(service.store), index);
      assert.equal(index.entries.length, 1);
      assert.ok(agentIndexPath(root, 'agent_a').length > 0);
    } finally {
      lock.release();
    }
  });
  test('v2 rebuild uses ledger high-water and preserves seq=0 on empty history', () => {
    const root = temp();
    const service = testService({ root, agentId: 'agent_a' });
    service.init();
    service.create({ contentClass: 'distilled', kind: 'event', title: 'a', body: 'a' });
    service.create({ contentClass: 'distilled', kind: 'event', title: 'b', body: 'b' });
    const lock = AgentLock.acquire(root);
    try {
      const first = rebuildIndexV2(service.store);
      assert.equal(first.version, 2);
      assert.equal(first.deletion_commit_seq, 0);
      assert.equal(first.last_committed_transaction_id, null);
      const second = rebuildIndexV2(service.store);
      assert.equal(second.deletion_commit_seq, 0);
      assert.equal(second.entries.length, 2);
    } finally {
      lock.release();
    }
  });

});

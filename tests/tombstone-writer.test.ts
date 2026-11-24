import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, describe, test } from 'node:test';
import { AgentLock } from '../src/core/lock.ts';
import { testService } from '../support/service-fixture.ts';
import { appendTombstone, serializeTombstone } from '../src/storage/tombstone-writer.ts';
import { readTombstoneSource } from '../src/storage/tombstone-ledger.ts';
import type { TombstoneRecord } from '../src/storage/tombstone-ledger.ts';
const dirs: string[] = [];
function temp(): string {
  const dir = mkdtempSync(join(tmpdir(), 'acm-tomb-writer-'));
  dirs.push(dir);
  return dir;
}
after(() => {
  for (const dir of dirs) rmSync(dir, { recursive: true, force: true });
});

function record(seq: number, txid: string, memory: string): TombstoneRecord {
  return {
    format: 'agentmemory-tombstone',
    format_version: 1,
    agent_id: 'agent_a',
    memory_id: memory,
    txid,
    deletion_commit_seq: seq,
    deleted_at: '2026-11-16T00:00:00.000Z',
    source_sha256: '0'.repeat(64),
    source_bytes: 912,
    source_persona_id: 'main',
  };
}

describe('tombstone writer', () => {
  test('first append creates canonical line; second append advances seq', () => {
    const root = temp();
    const service = testService({ root, agentId: 'agent_a' });
    service.init();
    const lock = AgentLock.acquire(root);
    try {
      const one = record(1, 'del-1-00000001', 'mem-20261116-000000-aaaaaa');
      const first = appendTombstone(service.store, root, one);
      assert.equal(first.appended, true);
      assert.equal(first.durability, 'dir_sync');
      assert.equal(readFileSync(join(root, 'tombstones.jsonl'), 'utf8'), serializeTombstone(one).toString('utf8'));
      const two = record(2, 'del-1-00000002', 'mem-20261116-000000-bbbbbb');
      const second = appendTombstone(service.store, root, two);
      assert.equal(second.appended, true);
      assert.equal(second.record.deletion_commit_seq, 2);
    } finally {
      lock.release();
    }
  });

  test('identical txid is idempotent; conflicting txid/memory rejects', () => {
    const root = temp();
    const service = testService({ root, agentId: 'agent_a' });
    service.init();
    const lock = AgentLock.acquire(root);
    try {
      const one = record(1, 'del-1-00000001', 'mem-20261116-000000-aaaaaa');
      appendTombstone(service.store, root, one);
      const again = appendTombstone(service.store, root, one);
      assert.equal(again.appended, false);
      assert.throws(
        () =>
          appendTombstone(
            service.store,
            root,
            record(2, 'del-1-00000002', 'mem-20261116-000000-aaaaaa'),
          ),
        { name: 'IntegrityError' },
      );
      assert.throws(
        () =>
          appendTombstone(
            service.store,
            root,
            { ...one, deleted_at: '2026-11-17T00:00:00.000Z' },
          ),
        { name: 'IntegrityError' },
      );
    } finally {
      lock.release();
    }
  });

  test('seq must be ledger max + 1', () => {
    const root = temp();
    const service = testService({ root, agentId: 'agent_a' });
    service.init();
    const lock = AgentLock.acquire(root);
    try {
      assert.throws(
        () => appendTombstone(service.store, root, record(2, 'del-1-00000002', 'mem-20261116-000000-bbbbbb')),
        { name: 'IntegrityError' },
      );
    } finally {
      lock.release();
    }
  });

  test('same memory_id is independently deletable per Agent', () => {
    const root = temp();
    const service = testService({ root, agentId: 'agent_a' });
    service.init();
    const lock = AgentLock.acquire(root);
    try {
      const memory = 'mem-20261116-000000-aaaaaa';
      appendTombstone(service.store, root, record(1, 'del-1-00000001', memory));
      appendTombstone(service.store, root, {
        ...record(1, 'del-2-00000001', memory),
        agent_id: 'agent_b',
      });
      const rows = readTombstoneSource(root).ledger.records;
      assert.deepEqual(
        rows.map((row) => [row.agent_id, row.memory_id, row.deletion_commit_seq]),
        [
          ['agent_a', memory, 1],
          ['agent_b', memory, 1],
        ],
      );
    } finally {
      lock.release();
    }
  });
});

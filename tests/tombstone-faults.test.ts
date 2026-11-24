import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, describe, test } from 'node:test';
import { LocalMemoryStore } from '../src/storage/local-store.ts';
import { createFaultFsOps } from '../src/core/fsops.ts';
import { testFsOps } from '../support/fsops-fixture.ts';
import { testService } from '../support/service-fixture.ts';
import { appendTombstone } from '../src/storage/tombstone-writer.ts';
import { readTombstoneSource } from '../src/storage/tombstone-ledger.ts';

const dirs: string[] = [];
function temp(): string {
  const dir = mkdtempSync(join(tmpdir(), 'acm-tomb-fault-'));
  dirs.push(dir);
  return dir;
}
after(() => {
  for (const dir of dirs) rmSync(dir, { recursive: true, force: true });
});

function record() {
  return {
    format: 'agentmemory-tombstone' as const,
    format_version: 1 as const,
    agent_id: 'agent_a',
    memory_id: 'mem-20261116-000000-aaaaaa',
    txid: 'del-1-00000001',
    deletion_commit_seq: 1,
    deleted_at: '2026-11-16T00:00:00.000Z',
    source_sha256: '0'.repeat(64),
    source_bytes: 912,
    source_persona_id: 'main',
  };
}

describe('tombstone append fault boundary', () => {
  for (const plan of [
    { op: 'openAppend' as const, at: 1, expectedRecords: 0 },
    { op: 'write' as const, at: 1, lineMayExist: false },
    { op: 'fsync' as const, at: 1, expectedRecords: 1 },
    { op: 'close' as const, at: 1, lineMayExist: true },
  ]) {
    test(`append failure on ${plan.op} never returns success`, () => {
      const root = temp();
      const base = testService({ root, agentId: 'agent_a' });
      base.init();
      const ops = createFaultFsOps(testFsOps, [{ op: plan.op, at: plan.at }]);
      const store = new LocalMemoryStore(root, 'agent_a', { fsOps: ops });
      assert.throws(() => appendTombstone(store, root, record()));
      const path = join(root, 'tombstones.jsonl');
      if (existsSync(path)) {
        assert.ok(readTombstoneSource(root).ledger.records.length <= 1);
      } else {
        assert.equal(plan.expectedRecords, 0);
      }
    });
  }
});

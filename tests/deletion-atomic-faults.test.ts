import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, describe, test } from 'node:test';
import { testService } from '../support/service-fixture.ts';
import { LocalMemoryStore } from '../src/storage/local-store.ts';
import { testFsOps } from '../support/fsops-fixture.ts';
import { createFaultFsOps } from '../src/core/fsops.ts';
import {
  emptyJournalV2,
  readJournalFile,
  writeJournalV2,
} from '../src/storage/deletion-journal-v2.ts';
import {
  readDeletionMarker,
  writeDeletionMarker,
} from '../src/storage/deletion-marker.ts';

const dirs: string[] = [];
function temp(): string {
  const dir = mkdtempSync(join(tmpdir(), 'acm-atomic-'));
  dirs.push(dir);
  return dir;
}
after(() => {
  for (const dir of dirs) rmSync(dir, { recursive: true, force: true });
});

function marker(phase: 'prepared' | 'quarantined' = 'prepared') {
  return {
    format: 'agentmemory-deletion-active' as const,
    format_version: 1 as const,
    agent_id: 'agent_a',
    txid: 'del-m6x0abc-1a2b3c4d',
    phase,
    nonce: '0123456789abcdef',
    updated_at: '2026-11-16T00:00:00.000Z',
  };
}

describe('journal/marker atomic failure preserves evidence', () => {
  test('journal open/fsync/rename failure leaves old bytes intact', () => {
    const root = temp();
    const service = testService({ root, agentId: 'agent_a' });
    service.init();
    const path = join(root, 'agents', 'agent_a', 'deletion-journal.json');
    writeJournalV2(service.store, emptyJournalV2('agent_a'), path);
    const before = readFileSync(path);
    for (const plan of [
      { op: 'openExclusive' as const, at: 1 },
      { op: 'fsync' as const, at: 1 },
      { op: 'rename' as const, at: 1 },
    ]) {
      const ops = createFaultFsOps(testFsOps, [plan]);
      const store = new LocalMemoryStore(root, 'agent_a', { fsOps: ops });
      assert.throws(() => writeJournalV2(store, emptyJournalV2('agent_a'), path));
      assert.deepEqual(readFileSync(path), before);
    }
  });

  test('journal dir-sync failure keeps the new journal and does not delete it', () => {
    const root = temp();
    const service = testService({ root, agentId: 'agent_a' });
    service.init();
    const path = join(root, 'agents', 'agent_a', 'deletion-journal.json');
    writeJournalV2(service.store, emptyJournalV2('agent_a'), path);
    const ops = createFaultFsOps(testFsOps, [{ op: 'fsyncDir', at: 1 }]);
    const store = new LocalMemoryStore(root, 'agent_a', { fsOps: ops });
    assert.throws(() => writeJournalV2(store, emptyJournalV2('agent_a'), path));
    assert.equal(existsSync(path), true);
    assert.equal(readJournalFile(path, 'agent_a', service.store.fsOps)?.records.length, 0);
  });

  test('marker open/fsync/rename failure leaves old bytes intact', () => {
    const root = temp();
    const service = testService({ root, agentId: 'agent_a' });
    service.init();
    const path = join(root, 'agents', 'agent_a', 'deletion-active.json');
    writeDeletionMarker(service.store, path, marker());
    const before = readFileSync(path);
    for (const plan of [
      { op: 'openExclusive' as const, at: 1 },
      { op: 'fsync' as const, at: 1 },
      { op: 'rename' as const, at: 1 },
    ]) {
      const ops = createFaultFsOps(testFsOps, [plan]);
      const store = new LocalMemoryStore(root, 'agent_a', { fsOps: ops });
      assert.throws(() => writeDeletionMarker(store, path, marker('quarantined')));
      assert.deepEqual(readFileSync(path), before);
    }
  });

  test('marker dir-sync failure keeps the new marker', () => {
    const root = temp();
    const service = testService({ root, agentId: 'agent_a' });
    service.init();
    const path = join(root, 'agents', 'agent_a', 'deletion-active.json');
    writeDeletionMarker(service.store, path, marker());
    const ops = createFaultFsOps(testFsOps, [{ op: 'fsyncDir', at: 1 }]);
    const store = new LocalMemoryStore(root, 'agent_a', { fsOps: ops });
    assert.throws(() => writeDeletionMarker(store, path, marker('quarantined')));
    assert.equal(readDeletionMarker(path, 'agent_a', service.store.fsOps)?.phase, 'quarantined');
  });
});

import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, describe, test } from 'node:test';
import { AgentLock } from '../src/core/lock.ts';
import { MemoryService } from '../src/core/memory-service.ts';
import { readJournalFile } from '../src/storage/deletion-journal-v2.ts';
import { readDeletionMarker } from '../src/storage/deletion-marker.ts';
import { testService } from '../support/service-fixture.ts';
import { testFsOps } from '../support/fsops-fixture.ts';
import type { FsOpsV1b } from '../src/core/fsops.ts';

const dirs: string[] = [];
function temp(): string {
  const dir = mkdtempSync(join(tmpdir(), 'acm-checkpoints-'));
  dirs.push(dir);
  return dir;
}
after(() => {
  for (const dir of dirs) rmSync(dir, { recursive: true, force: true });
});

const NAMES = [
  'deletion:journal-prepared',
  'deletion:marker-prepared',
  'deletion:quarantine-renamed',
  'deletion:journal-quarantined',
  'deletion:marker-quarantined',
  'deletion:index-written',
  'deletion:journal-index-committed',
  'deletion:marker-index-committed',
  'deletion:tombstone-time-fixed',
  'deletion:tombstone-durable',
  'deletion:journal-cleanup-pending',
  'deletion:marker-cleanup-pending',
  'deletion:quarantine-purged',
  'deletion:marker-removed',
  'deletion:journal-removed',
];

describe('checkpoint order', () => {
  test('15 checkpoints fire once in order; journal checkpoint precedes marker', () => {
    const root = temp();
    const base = testService({ root, agentId: 'agent_a' });
    base.init();
    const card = base.create({ contentClass: 'distilled', kind: 'event', title: 'x', body: 'x' });
    const j = join(root, 'agents', 'agent_a', 'deletion-journal.json');
    const m = join(root, 'agents', 'agent_a', 'deletion-active.json');
    const seen: Array<{ name: string; journal: string | null; marker: string | null }> = [];
    const ops: FsOpsV1b = {
      ...testFsOps,
      checkpoint: (name: string) => {
        const journal = readJournalFile(j, 'agent_a', testFsOps);
        const marker = readDeletionMarker(m, 'agent_a', testFsOps);
        seen.push({
          name,
          journal: journal?.records[0]?.phase ?? null,
          marker: marker?.phase ?? null,
        });
      },
    };
    const lock = AgentLock.acquire(root);
    try {
      new MemoryService({ root, agentId: 'agent_a', lock, fsOps: ops }).remove(card.meta.id);
    } finally {
      lock.release();
    }
    assert.deepEqual(seen.map((e) => e.name), NAMES);
    assert.equal(seen[0]?.journal, 'prepared');
    assert.equal(seen[0]?.marker, null);
    assert.equal(seen[1]?.marker, 'prepared');
    // Journal advances first, marker is exactly one phase behind at the journal checkpoint.
    assert.equal(seen[3]?.journal, 'quarantined');
    assert.equal(seen[3]?.marker, 'prepared');
    assert.equal(seen[6]?.journal, 'index_committed');
    assert.equal(seen[6]?.marker, 'quarantined');
    assert.equal(seen[10]?.journal, 'cleanup_pending');
    assert.equal(seen[10]?.marker, 'index_committed');
  });
});

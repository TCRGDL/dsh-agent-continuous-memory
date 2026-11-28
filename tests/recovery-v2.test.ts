import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, describe, test } from 'node:test';
import { AgentLock } from '../src/core/lock.ts';
import { MemoryService } from '../src/core/memory-service.ts';
import { testService } from '../support/service-fixture.ts';
import { testFsOps } from '../support/fsops-fixture.ts';
import type { FsOpsV1b } from '../src/core/fsops.ts';
import {
  classifyDeletionV2,
  executeDeletionRecovery,
} from '../src/storage/deletion-recovery-v2.ts';

const dirs: string[] = [];
function temp(): string {
  const dir = mkdtempSync(join(tmpdir(), 'acm-recovery-v2-'));
  dirs.push(dir);
  return dir;
}
after(() => {
  for (const dir of dirs) rmSync(dir, { recursive: true, force: true });
});

interface Scene {
  root: string;
  card: ReturnType<ReturnType<typeof testService>['create']>;
  service: ReturnType<typeof testService>;
}

function crashAt(checkpointName: string): Scene {
  const root = temp();
  const base = testService({ root, agentId: 'agent_a' });
  base.init();
  const card = base.create({ contentClass: 'distilled', kind: 'event', title: 'x', body: 'x' });
  const ops: FsOpsV1b = {
    ...testFsOps,
    checkpoint: (name: string) => {
      if (name === checkpointName) throw new Error(`crash at ${name}`);
    },
  };
  const lock = AgentLock.acquire(root);
  try {
    assert.throws(
      () => new MemoryService({ root, agentId: 'agent_a', lock, fsOps: ops }).remove(card.meta.id),
    );
  } finally {
    lock.release();
  }
  return { root, card, service: base };
}

function fileState(path: string): { exists: boolean; data?: string } {
  return existsSync(path) ? { exists: true, data: readFileSync(path).toString('base64') } : { exists: false };
}

function snapshot(root: string, cardPath: string): Record<string, unknown> {
  const p = paths(root);
  const qFiles: Record<string, string> = {};
  if (existsSync(p.q)) {
    for (const name of readdirSync(p.q).sort()) {
      qFiles[name] = readFileSync(join(p.q, name)).toString('base64');
    }
  }
  return {
    j: fileState(p.j),
    m: fileState(p.m),
    i: fileState(p.i),
    t: fileState(p.t),
    o: fileState(cardPath),
    q: { exists: existsSync(p.q), files: qFiles },
  };
}

function paths(root: string) {
  return {
    j: join(root, 'agents', 'agent_a', 'deletion-journal.json'),
    m: join(root, 'agents', 'agent_a', 'deletion-active.json'),
    q: join(root, 'agents', 'agent_a', 'quarantine'),
    i: join(root, 'agents', 'agent_a', 'index.json'),
    t: join(root, 'tombstones.jsonl'),
  };
}

describe('W1–W6 classifier/executor', () => {
  test('W1 abort leaves O and removes M/J', () => {
    const s = crashAt('deletion:marker-prepared');
    assert.equal(classifyDeletionV2(s.service.store, s.card.meta.id).classification, 'W1');
    const p = paths(s.root);
    const before = readFileSync(s.card.filePath);
    const report = executeDeletionRecovery(s.service.store, s.card.meta.id);
    assert.deepEqual(report.restored, []);
    assert.deepEqual(readFileSync(s.card.filePath), before);
    assert.equal(existsSync(p.j), false);
    assert.equal(existsSync(p.m), false);
  });

  test('W2 restore returns Q to O and clears M/J', () => {
    const s = crashAt('deletion:journal-quarantined');
    assert.equal(classifyDeletionV2(s.service.store, s.card.meta.id).classification, 'W2');
    const before = readFileSync(join(paths(s.root).q, readdirQ(paths(s.root).q)[0]!));
    const report = executeDeletionRecovery(s.service.store, s.card.meta.id);
    assert.deepEqual(report.restored, [s.card.meta.id]);
    assert.deepEqual(readFileSync(s.card.filePath), before);
    assert.equal(existsSync(paths(s.root).j), false);
    assert.equal(existsSync(paths(s.root).m), false);
  });

  test('W2bis blocks when index is missing', () => {
    const s = crashAt('deletion:journal-quarantined');
    rmSync(paths(s.root).i);
    const before = snapshot(s.root, s.card.filePath);
    assert.equal(classifyDeletionV2(s.service.store, s.card.meta.id).classification, 'W2bis');
    assert.deepEqual(snapshot(s.root, s.card.filePath), before);
    const report = executeDeletionRecovery(s.service.store, s.card.meta.id);
    assert.equal(report.needsAttention.length, 1);
    assert.deepEqual(snapshot(s.root, s.card.filePath), before);
    assert.equal(existsSync(s.card.filePath), false);
  });

  test('W3 continues, appends T and completes', () => {
    const s = crashAt('deletion:index-written');
    const plan = classifyDeletionV2(s.service.store, s.card.meta.id);
    assert.equal(plan.classification, 'W3');
    const report = executeDeletionRecovery(s.service.store, s.card.meta.id);
    assert.deepEqual(report.completed, [s.card.meta.id]);
    assert.equal(existsSync(paths(s.root).j), false);
    assert.equal(existsSync(paths(s.root).m), false);
    assert.deepEqual(readdirSync(paths(s.root).q), []);
    assert.equal(existsSync(paths(s.root).t), true);
  });

  test('W3b reuses fixed tombstone time', () => {
    const s = crashAt('deletion:tombstone-time-fixed');
    const plan = classifyDeletionV2(s.service.store, s.card.meta.id);
    assert.equal(plan.classification, 'W3b');
    const j = JSON.parse(readFileSync(paths(s.root).j, 'utf8'));
    const fixed = j.records[0].tombstone_at as string;
    executeDeletionRecovery(s.service.store, s.card.meta.id);
    const line = readFileSync(paths(s.root).t, 'utf8').trim();
    assert.equal(JSON.parse(line).deleted_at, fixed);
  });

  test('W4 finishes an already durable Tombstone', () => {
    const s = crashAt('deletion:tombstone-durable');
    assert.equal(classifyDeletionV2(s.service.store, s.card.meta.id).classification, 'W4');
    const report = executeDeletionRecovery(s.service.store, s.card.meta.id);
    assert.deepEqual(report.completed, [s.card.meta.id]);
    assert.deepEqual(readdirSync(paths(s.root).q), []);
  });

  test('W5 clears M/J after Q was purged', () => {
    const s = crashAt('deletion:quarantine-purged');
    assert.equal(classifyDeletionV2(s.service.store, s.card.meta.id).classification, 'W5');
    const report = executeDeletionRecovery(s.service.store, s.card.meta.id);
    assert.deepEqual(report.completed, [s.card.meta.id]);
    assert.equal(existsSync(paths(s.root).j), false);
    assert.equal(existsSync(paths(s.root).m), false);
  });

  test('W6 blocks a marker/txid mismatch without writes', () => {
    const s = crashAt('deletion:journal-quarantined');
    const p = paths(s.root);
    const marker = JSON.parse(readFileSync(p.m, 'utf8'));
    marker.txid = 'del-orphan-12345678';
    writeFileSync(p.m, JSON.stringify(marker));
    const before = snapshot(s.root, s.card.filePath);
    assert.equal(classifyDeletionV2(s.service.store, s.card.meta.id).classification, 'W6');
    assert.deepEqual(snapshot(s.root, s.card.filePath), before);
    const report = executeDeletionRecovery(s.service.store, s.card.meta.id);
    assert.equal(report.needsAttention.length, 1);
    assert.deepEqual(snapshot(s.root, s.card.filePath), before);
    assert.equal(existsSync(s.card.filePath), false);
  });

  test('file_fsync_only scene is not upgraded without real root sync', () => {
    const root = temp();
    const unsupported = {
      ...testFsOps,
      durability: () => ({ fileFsync: true as const, dirSync: 'unsupported' as const, platform: 'win32' as const }),
    };
    const base = testService({ root, agentId: 'agent_a', fsOps: unsupported });
    base.init();
    const card = base.create({ contentClass: 'distilled', kind: 'event', title: 'x', body: 'x' });
    assert.throws(() => base.remove(card.meta.id), { code: 'DURABILITY_LIMITED' });
    const p = paths(root);
    const j = JSON.parse(readFileSync(p.j, 'utf8'));
    assert.equal(j.records[0].phase, 'index_committed');
    assert.equal(j.records[0].durability, 'file_fsync_only');
    const before = snapshot(root, card.filePath);
    const unsupportedStore = testService({ root, agentId: 'agent_a', fsOps: unsupported }).store;
    assert.throws(() => executeDeletionRecovery(unsupportedStore, card.meta.id), { code: 'DURABILITY_LIMITED' });
    assert.deepEqual(snapshot(root, card.filePath), before);



    const supported = testService({ root, agentId: 'agent_a' });
    const done = executeDeletionRecovery(supported.store, card.meta.id);
    assert.deepEqual(done.completed, [card.meta.id]);
    assert.equal(existsSync(p.j), false);
    assert.equal(existsSync(p.m), false);
    assert.deepEqual(readdirSync(p.q), []);
  });

  test('cleanup_pending with Q present is recovered by purge', () => {
    const s = crashAt('deletion:journal-cleanup-pending');
    assert.equal(classifyDeletionV2(s.service.store, s.card.meta.id).classification, 'cleanup');
    const report = executeDeletionRecovery(s.service.store, s.card.meta.id);
    assert.deepEqual(report.purged, [s.card.meta.id]);
    assert.equal(existsSync(paths(s.root).j), false);
    assert.equal(existsSync(paths(s.root).m), false);
  });

  test('R1 marker already removed completes J cleanup idempotently', () => {
    const s = crashAt('deletion:marker-removed');
    assert.equal(classifyDeletionV2(s.service.store, s.card.meta.id).classification, 'W5');
    const p = paths(s.root);
    executeDeletionRecovery(s.service.store, s.card.meta.id);
    assert.equal(existsSync(p.j), false);
    const snapshot = readFileSync(p.t);
    assert.equal(classifyDeletionV2(s.service.store, s.card.meta.id).classification, 'none');
    executeDeletionRecovery(s.service.store, s.card.meta.id);
    assert.deepEqual(readFileSync(p.t), snapshot);
  });

  test('W5 with a tampered tombstone hash is blocked/no-mutation', () => {
    const s = crashAt('deletion:quarantine-purged');
    const p = paths(s.root);
    const j = JSON.parse(readFileSync(p.j, 'utf8'));
    j.records[0].tombstone_sha256 = '0'.repeat(64);
    writeFileSync(p.j, JSON.stringify(j));
    const before = snapshot(s.root, s.card.filePath);
    assert.equal(classifyDeletionV2(s.service.store, s.card.meta.id).classification, 'W6');
    assert.deepEqual(snapshot(s.root, s.card.filePath), before);
    const report = executeDeletionRecovery(s.service.store, s.card.meta.id);
    assert.equal(report.needsAttention.length, 1);
    assert.deepEqual(snapshot(s.root, s.card.filePath), before);
  });
});

function readdirQ(path: string): string[] {
  return existsSync(path) ? readdirSync(path) : [];
}

import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { after, describe, test } from 'node:test';
import { AgentLock } from '../src/core/lock.ts';
import { testFsOps } from '../support/fsops-fixture.ts';
import { MemoryService } from '../src/core/memory-service.ts';
import { testService } from '../support/service-fixture.ts';
import { readTombstoneSource } from '../src/storage/tombstone-ledger.ts';
import { sha256 } from '../src/core/hash.ts';

const dirs: string[] = [];
function temp(): string {
  const dir = mkdtempSync(join(tmpdir(), 'acm-crash-'));
  dirs.push(dir);
  return dir;
}
after(() => {
  for (const dir of dirs) rmSync(dir, { recursive: true, force: true });
});

const project = resolve(import.meta.dirname, '..');
function run(script: string, args: string[]) {
  return spawnSync(process.execPath, [join(project, 'support', script), ...args], {
    cwd: project,
    encoding: 'utf8',
    timeout: 30_000,
  });
}

function scene() {
  const root = temp();
  const service = testService({ root, agentId: 'agent_a' });
  service.init();
  const card = service.create({ contentClass: 'distilled', kind: 'event', title: 'x', body: 'x' });
  const st = statSync(card.filePath, { bigint: true });
  return { root, service, card, original: readFileSync(card.filePath), identity: { dev: st.dev, ino: st.ino } };
}

function paths(root: string) {
  return {
    j: join(root, 'agents', 'agent_a', 'deletion-journal.json'),
    m: join(root, 'agents', 'agent_a', 'deletion-active.json'),
    i: join(root, 'agents', 'agent_a', 'index.json'),
    t: join(root, 'tombstones.jsonl'),
    q: join(root, 'agents', 'agent_a', 'quarantine'),
  };
}

function assertCrash(root: string, result: ReturnType<typeof run>, checkpoint: string): void {
  assert.equal(result.error, undefined);
  if (process.platform === 'win32') {
    assert.notEqual(result.status, 0);
    assert.equal(result.signal, null);
  } else {
    assert.equal(result.signal, 'SIGKILL');
  }
  const proof = JSON.parse(readFileSync(join(root, 'crash-proof.json'), 'utf8')) as { checkpoint?: string };
  assert.equal(proof.checkpoint, checkpoint);
  assert.ok(result.stdout.includes("checkpoint:" + checkpoint));
}

interface ExpectedScene {
  phase: string;
  marker: string | null;
  originalPresent: boolean;
  quarantine: 0 | 1;
  tombstone: boolean;
  indexCommitted: boolean;
  identity?: { dev: bigint; ino: bigint };
}

/** Assert J/M/I/T/O/Q before recovery; called after assertCrash. */
function assertScene(root: string, original: Buffer, expected: ExpectedScene): void {
  const p = paths(root);
  const j = JSON.parse(readFileSync(p.j, 'utf8')) as { records: Array<Record<string, unknown>> };
  const record = j.records[0]!;
  assert.equal(record['phase'], expected.phase);
  assert.equal(existsSync(p.m), expected.marker !== null);
  if (expected.marker !== null) {
    const m = JSON.parse(readFileSync(p.m, 'utf8')) as {
      phase?: string;
      agent_id?: string;
      txid?: string;
      nonce?: string;
    };
    assert.equal(m.phase, expected.marker);
    assert.equal(m.agent_id, record['agent_id']);
    assert.equal(m.txid, record['txid']);
    assert.equal(m.nonce, record['marker_nonce']);
  }

  assert.equal(existsSync(p.q), true, 'quarantine directory exists');
  const qFiles = readdirSync(p.q);
  assert.equal(qFiles.length, expected.quarantine);
  if (expected.quarantine === 1) {
    assert.equal(qFiles[0], record['quarantine_name']);
    const qPath = join(p.q, qFiles[0]!);
    assert.deepEqual(readFileSync(qPath), original);
    if (expected.identity !== undefined) {
      const qStat = statSync(qPath, { bigint: true });
      assert.equal(qStat.dev, expected.identity.dev);
      assert.equal(qStat.ino, expected.identity.ino);
    }
  }

  assert.equal(existsSync(p.t), expected.tombstone);
  if (expected.tombstone) {
    const txid = String(record['txid']);
    const line = readTombstoneSource(root).ledger.lines.find((row) => row.record.txid === txid);
    assert.ok(line, 'Tombstone for current transaction exists');
    const t = line!.record;
    assert.equal(t.agent_id, 'agent_a');
    assert.equal(t.memory_id, record['memory_id']);
    assert.equal(t.deletion_commit_seq, record['deletion_commit_seq']);
    assert.equal(t.deleted_at, record['tombstone_at']);
    if (record['tombstone_sha256'] !== null) {
      assert.equal(record['tombstone_sha256'], sha256(line!.raw));
    }
    if (expected.phase === 'cleanup_pending') {
      assert.notEqual(record['tombstone_sha256'], null, 'cleanup_pending requires Tombstone hash');
      assert.equal(record['tombstone_sha256'], sha256(line!.raw));
    }
  }

  const i = JSON.parse(readFileSync(p.i, 'utf8')) as {
    last_committed_transaction_id?: string | null;
    deletion_commit_seq?: number;
  };
  if (expected.indexCommitted) {
    assert.equal(i.last_committed_transaction_id, record['txid']);
    if (record['deletion_commit_seq'] !== null) {
      assert.equal(i.deletion_commit_seq, record['deletion_commit_seq']);
    } else {
      assert.equal(typeof i.deletion_commit_seq, 'number');
    }
  } else {
    assert.notEqual(i.last_committed_transaction_id, record['txid']);
  }

  assert.equal(existsSync(join(root, 'agents', 'agent_a', 'memories', `${String(record['memory_id'])}.md`)), expected.originalPresent);
  if (expected.originalPresent) {
    assert.deepEqual(readFileSync(join(root, 'agents', 'agent_a', 'memories', `${String(record['memory_id'])}.md`)), original);
  }
}

function recover(root: string) {
  // Test harness: child was actually SIGKILLed, so its .lock is stale evidence.
  rmSync(join(root, '.lock'), { force: true });
  const lock = AgentLock.acquire(root);
  try {
    return new MemoryService({ root, agentId: 'agent_a', lock, fsOps: testFsOps }).recoverDeletions();
  } finally {
    lock.release();
  }
}

describe('real child-process SIGKILL/restart', () => {
  test('W1 crash aborts and keeps original bytes', () => {
    const { root, card, original } = scene();
    const child = run('crash-delete.ts', [root, 'agent_a', card.meta.id, 'deletion:journal-prepared']);
    assertCrash(root, child, 'deletion:journal-prepared');
    assertScene(root, original, {
      phase: 'prepared',
      marker: null,
      originalPresent: true,
      quarantine: 0,
      tombstone: false,
      indexCommitted: false,
    });
    const report = recover(root);
    assert.deepEqual(report.restored, []);
    assert.deepEqual(readFileSync(card.filePath), original);
    assert.equal(existsSync(paths(root).j), false);
    assert.equal(existsSync(paths(root).m), false);
    assert.equal(existsSync(paths(root).t), false);
  });

  test('W2 crash restores exact renamed Q to O', () => {
    const { root, card, original, identity } = scene();
    const child = run('crash-delete.ts', [root, 'agent_a', card.meta.id, 'deletion:quarantine-renamed']);
    assertCrash(root, child, 'deletion:quarantine-renamed');
    assertScene(root, original, {
      phase: 'prepared',
      marker: 'prepared',
      originalPresent: false,
      quarantine: 1,
      tombstone: false,
      indexCommitted: false,
      identity,
    });
    const report = recover(root);
    assert.deepEqual(report.restored, [card.meta.id]);
    assert.deepEqual(readFileSync(card.filePath), original);
    assert.equal(existsSync(paths(root).j), false);
    assert.equal(existsSync(paths(root).m), false);
    assert.deepEqual(readdirSync(paths(root).q), []);
  });

  test('W3 crash continues after index commit', () => {
    const { root, card, original } = scene();
    const child = run('crash-delete.ts', [root, 'agent_a', card.meta.id, 'deletion:index-written']);
    assertCrash(root, child, 'deletion:index-written');
    assertScene(root, original, {
      phase: 'quarantined',
      marker: 'quarantined',
      originalPresent: false,
      quarantine: 1,
      tombstone: false,
      indexCommitted: true,
    });
    recover(root);
    assert.equal(existsSync(card.filePath), false);
    assert.equal(existsSync(paths(root).t), true);
    assert.equal(existsSync(paths(root).j), false);
    assert.equal(existsSync(paths(root).m), false);
    assert.deepEqual(readdirSync(paths(root).q), []);
  });

  test('W4 crash after durable Tombstone completes cleanup', () => {
    const { root, card, original } = scene();
    const child = run('crash-delete.ts', [root, 'agent_a', card.meta.id, 'deletion:tombstone-durable']);
    assertCrash(root, child, 'deletion:tombstone-durable');
    assertScene(root, original, {
      phase: 'index_committed',
      marker: 'index_committed',
      originalPresent: false,
      quarantine: 1,
      tombstone: true,
      indexCommitted: true,
    });
    recover(root);
    assert.equal(existsSync(card.filePath), false);
    assert.equal(existsSync(paths(root).j), false);
    assert.equal(existsSync(paths(root).m), false);
    assert.deepEqual(readdirSync(paths(root).q), []);
  });

  test('W5 crash only clears M/J after Q purge', () => {
    const { root, card, original } = scene();
    const child = run('crash-delete.ts', [root, 'agent_a', card.meta.id, 'deletion:quarantine-purged']);
    assertCrash(root, child, 'deletion:quarantine-purged');
    assertScene(root, original, {
      phase: 'cleanup_pending',
      marker: 'cleanup_pending',
      originalPresent: false,
      quarantine: 0,
      tombstone: true,
      indexCommitted: true,
    });
    recover(root);
    assert.equal(existsSync(card.filePath), false);
    assert.equal(existsSync(paths(root).j), false);
    assert.equal(existsSync(paths(root).m), false);
    assert.deepEqual(readdirSync(paths(root).q), []);
  });

  test('R1 marker-removed crash completes J and second recovery is a no-op', () => {
    const { root, card, original } = scene();
    const child = run('crash-delete.ts', [root, 'agent_a', card.meta.id, 'deletion:marker-removed']);
    assertCrash(root, child, 'deletion:marker-removed');
    assertScene(root, original, {
      phase: 'cleanup_pending',
      marker: null,
      originalPresent: false,
      quarantine: 0,
      tombstone: true,
      indexCommitted: true,
    });
    recover(root);
    const t = readFileSync(paths(root).t);
    assert.equal(existsSync(paths(root).j), false);
    assert.equal(existsSync(paths(root).m), false);
    recover(root);
    assert.deepEqual(readFileSync(paths(root).t), t);
    assert.equal(existsSync(paths(root).j), false);
    assert.equal(existsSync(paths(root).m), false);
  });

  test('R2 recovery-again-crash after restore is idempotent', () => {
    const { root, card, original, identity } = scene();
    const child = run('crash-delete.ts', [root, 'agent_a', card.meta.id, 'deletion:journal-quarantined']);
    assertCrash(root, child, 'deletion:journal-quarantined');
    assertScene(root, original, {
      phase: 'quarantined',
      marker: 'prepared',
      originalPresent: false,
      quarantine: 1,
      tombstone: false,
      indexCommitted: false,
    });
    rmSync(join(root, '.lock'), { force: true });
    const second = run('crash-recover.ts', [root, 'agent_a', 'deletion:original-restored']);
    assertCrash(root, second, 'deletion:original-restored');

    // Restore completed; Marker/Journal cleanup has not started.
    assert.deepEqual(readFileSync(card.filePath), original);
    const restored = statSync(card.filePath, { bigint: true });
    assert.equal(restored.dev, identity.dev);
    assert.equal(restored.ino, identity.ino);
    assert.deepEqual(readdirSync(paths(root).q), []);
    const j = JSON.parse(readFileSync(paths(root).j, 'utf8')) as { records: Array<Record<string, unknown>> };
    assert.equal(j.records[0]?.['phase'], 'quarantined');
    const m = JSON.parse(readFileSync(paths(root).m, 'utf8')) as { phase?: string };
    assert.equal(m.phase, 'prepared');
    const i = JSON.parse(readFileSync(paths(root).i, 'utf8')) as { last_committed_transaction_id?: string | null };
    assert.notEqual(i.last_committed_transaction_id, j.records[0]?.['txid']);
    assert.equal(existsSync(paths(root).t), false);

    const report = recover(root);
    assert.deepEqual(report.restored, []);
    assert.deepEqual(readFileSync(card.filePath), original);
    assert.equal(existsSync(paths(root).j), false);
    assert.equal(existsSync(paths(root).m), false);
    assert.deepEqual(readdirSync(paths(root).q), []);
    assert.equal(existsSync(paths(root).t), false);
    recover(root);
    assert.deepEqual(readFileSync(card.filePath), original);
  });
});

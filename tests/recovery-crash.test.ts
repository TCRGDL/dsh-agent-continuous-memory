import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { after, describe, test } from 'node:test';
import { AgentLock } from '../src/core/lock.ts';
import { testFsOps } from '../support/fsops-fixture.ts';
import { MemoryService } from '../src/core/memory-service.ts';
import { testService } from '../support/service-fixture.ts';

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
  return { root, service, card };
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

function recover(root: string) {
  // The child was actually SIGKILLed; its .lock is stale test evidence.
  rmSync(join(root, '.lock'), { force: true });
  const lock = AgentLock.acquire(root);
  try {
    return new MemoryService({ root, agentId: 'agent_a', lock, fsOps: testFsOps }).recoverDeletions();
  } finally {
    lock.release();
  }
}

describe('real child-process SIGKILL/restart', () => {
  test('W2 crash, parent restart restores original card', () => {
    const { root, card } = scene();
    const child = run('crash-delete.ts', [root, 'agent_a', card.meta.id, 'deletion:quarantine-renamed']);
    assert.notEqual(child.status, 0);
    assert.equal(existsSync(card.filePath), false);
    const report = recover(root);
    assert.deepEqual(report.restored, [card.meta.id]);
    assert.equal(existsSync(card.filePath), true);
    assert.equal(existsSync(join(root, 'agents', 'agent_a', 'deletion-journal.json')), false);
    assert.equal(existsSync(join(root, 'agents', 'agent_a', 'deletion-active.json')), false);
  });

  test('W4 crash after durable Tombstone, parent restart completes deletion', () => {
    const { root, card } = scene();
    const child = run('crash-delete.ts', [root, 'agent_a', card.meta.id, 'deletion:tombstone-durable']);
    assert.notEqual(child.status, 0);
    assert.equal(existsSync(join(root, 'tombstones.jsonl')), true);
    const report = recover(root);
    assert.equal(existsSync(card.filePath), false);
    assert.equal(existsSync(join(root, 'agents', 'agent_a', 'deletion-journal.json')), false);
    assert.equal(existsSync(join(root, 'agents', 'agent_a', 'deletion-active.json')), false);
  });

  test('recovery-again-crash after restore is idempotent', () => {
    const { root, card } = scene();
    const child = run('crash-delete.ts', [root, 'agent_a', card.meta.id, 'deletion:journal-quarantined']);
    assert.notEqual(child.status, 0);
    rmSync(join(root, '.lock'), { force: true });
    const second = run('crash-recover.ts', [root, 'agent_a', 'deletion:original-restored']);
    const before = readFileSync(card.filePath);
    const report = recover(root);
    assert.deepEqual(report.restored, []);
    assert.deepEqual(readFileSync(card.filePath), before);
    assert.equal(existsSync(join(root, 'agents', 'agent_a', 'deletion-journal.json')), false);
    assert.equal(existsSync(join(root, 'agents', 'agent_a', 'deletion-active.json')), false);
  });

  test('W1 crash aborts and keeps original bytes', () => {
    const { root, card } = scene();
    const child = run('crash-delete.ts', [root, 'agent_a', card.meta.id, 'deletion:journal-prepared']);
    assertCrash(root, child, 'deletion:journal-prepared');
    const sceneJ = JSON.parse(readFileSync(join(root, 'agents', 'agent_a', 'deletion-journal.json'), 'utf8'));
    assert.equal(sceneJ.records[0].phase, 'prepared');
    assert.equal(existsSync(join(root, 'agents', 'agent_a', 'deletion-active.json')), false);
    assert.equal(existsSync(join(root, 'tombstones.jsonl')), false);
    const before = readFileSync(card.filePath);
    const report = recover(root);
    assert.deepEqual(report.restored, []);
    assert.deepEqual(readFileSync(card.filePath), before);
    assert.equal(existsSync(join(root, 'agents', 'agent_a', 'deletion-journal.json')), false);
    assert.equal(existsSync(join(root, 'agents', 'agent_a', 'deletion-active.json')), false);
    assert.equal(existsSync(join(root, 'tombstones.jsonl')), false);
  });

  test('W3 crash continues after index commit', () => {
    const { root, card } = scene();
    const child = run('crash-delete.ts', [root, 'agent_a', card.meta.id, 'deletion:index-written']);
    assertCrash(root, child, 'deletion:index-written');
    recover(root);
    assert.equal(existsSync(card.filePath), false);
    assert.equal(existsSync(join(root, 'tombstones.jsonl')), true);
    assert.equal(existsSync(join(root, 'agents', 'agent_a', 'deletion-journal.json')), false);
    assert.equal(existsSync(join(root, 'agents', 'agent_a', 'deletion-active.json')), false);
  });

  test('W5 crash only clears M/J after Q purge', () => {
    const { root, card } = scene();
    const child = run('crash-delete.ts', [root, 'agent_a', card.meta.id, 'deletion:quarantine-purged']);
    assertCrash(root, child, 'deletion:quarantine-purged');
    assert.equal(existsSync(card.filePath), false);
    recover(root);
    assert.equal(existsSync(card.filePath), false);
    assert.equal(existsSync(join(root, 'agents', 'agent_a', 'deletion-journal.json')), false);
    assert.equal(existsSync(join(root, 'agents', 'agent_a', 'deletion-active.json')), false);
  });

  test('R1 marker-removed crash completes J and second recovery is a no-op', () => {
    const { root, card } = scene();
    const child = run('crash-delete.ts', [root, 'agent_a', card.meta.id, 'deletion:marker-removed']);
    assertCrash(root, child, 'deletion:marker-removed');
    recover(root);
    const p = {
      j: join(root, 'agents', 'agent_a', 'deletion-journal.json'),
      m: join(root, 'agents', 'agent_a', 'deletion-active.json'),
      t: join(root, 'tombstones.jsonl'),
    };
    assert.equal(existsSync(p.m), false);
    assert.equal(existsSync(p.j), false);
    const snapshot = readFileSync(p.t);
    recover(root);
    assert.deepEqual(readFileSync(p.t), snapshot);
    assert.equal(existsSync(p.j), false);
    assert.equal(existsSync(p.m), false);
  });
});

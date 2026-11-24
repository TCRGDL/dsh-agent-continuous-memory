import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';
import { after, describe, test } from 'node:test';
import { testService } from '../support/service-fixture.ts';
import { nodeFsOps } from '../src/core/fsops.ts';
import { AgentLock } from '../src/core/lock.ts';
import { readDeletionJournal, stageDeletion } from '../src/storage/deletion.ts';

const dirs: string[] = [];
const CLI = join(process.cwd(), 'src', 'cli.ts');

function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'acm-cli-lock-'));
  dirs.push(dir);
  return dir;
}

after(() => {
  for (const dir of dirs) rmSync(dir, { recursive: true, force: true });
});

function run(root: string, args: string[]) {
  const result = spawnSync(process.execPath, [CLI, ...args, '--root', root], {
    encoding: 'utf8',
    env: { ...process.env, AGENT_MEMORY_ROOT: root },
  });
  return { status: result.status, stdout: String(result.stdout), stderr: String(result.stderr) };
}

describe('CLI lock entry fixes', () => {
  test('cli_init_uses_the_lock_it_acquired', () => {
    const root = tempDir();
    const result = run(root, ['init', '--agent', 'agent_a']);
    assert.equal(result.status, 0, result.stderr);
    assert.equal(existsSync(join(root, 'agents', 'agent_a', 'memories')), true);
  });

  test('cli_delete_passes_the_acquired_lock_to_the_service', () => {
    const root = tempDir();
    const service = testService({ root, agentId: 'agent_a' });
    service.init();
    const card = service.create({
      contentClass: 'distilled',
      kind: 'event',
      title: 'delete me',
      body: 'body',
    });
    const result = run(root, ['delete', '--agent', 'agent_a', '--id', card.meta.id]);
    if (nodeFsOps.durability().dirSync === 'unsupported') {
      assert.equal(result.status, 1, result.stderr);
      assert.match(result.stderr, /DURABILITY_LIMITED/);
      assert.equal(existsSync(card.filePath), false);
      return;
    }
    assert.equal(result.status, 0, result.stderr);
    assert.equal(existsSync(card.filePath), false);
  });

  test('cli_lock_conflict_fails_and_releases_nothing', () => {
    const root = tempDir();
    const lock = AgentLock.acquire(root);
    try {
      const blocked = run(root, ['init', '--agent', 'agent_a']);
      assert.equal(blocked.status, 1, blocked.stderr);
      assert.match(blocked.stderr, /LOCKED/);
    } finally {
      lock.release();
    }
    const ok = run(root, ['init', '--agent', 'agent_a']);
    assert.equal(ok.status, 0, ok.stderr);
  });

  test('cli_delete_lock_conflict_leaves_card_and_journal_unchanged', () => {
    const root = tempDir();
    const service = testService({ root, agentId: 'agent_a' });
    service.init();
    const card = service.create({ contentClass: 'distilled', kind: 'event', title: 'locked', body: 'body' });
    const lock = AgentLock.acquire(root);
    try {
      const blocked = run(root, ['delete', '--agent', 'agent_a', '--id', card.meta.id]);
      assert.equal(blocked.status, 1, blocked.stderr);
      assert.match(blocked.stderr, /LOCKED/);
      assert.equal(existsSync(card.filePath), true);
      assert.deepEqual(readDeletionJournal(service.store), []);
    } finally {
      lock.release();
    }
  });

  test('cli_reindex_lock_conflict_does_not_rewrite_index', () => {
    const root = tempDir();
    const service = testService({ root, agentId: 'agent_a' });
    service.init();
    service.create({ contentClass: 'distilled', kind: 'event', title: 'locked', body: 'body' });
    const indexPath = join(root, 'agents', 'agent_a', 'index.json');
    const before = readFileSync(indexPath);
    const lock = AgentLock.acquire(root);
    try {
      const blocked = run(root, ['reindex', '--agent', 'agent_a']);
      assert.equal(blocked.status, 1, blocked.stderr);
      assert.match(blocked.stderr, /LOCKED/);
      assert.deepEqual(readFileSync(indexPath), before);
    } finally {
      lock.release();
    }
  });

  test('cli_failed_delete_releases_the_lock_for_the_next_command', () => {
    const root = tempDir();
    const service = testService({ root, agentId: 'agent_a' });
    service.init();
    const failed = run(root, ['delete', '--agent', 'agent_a', '--id', 'mem-20260101-000000-abcdef']);
    assert.equal(failed.status, 1, failed.stderr);
    const next = run(root, ['reindex', '--agent', 'agent_a']);
    assert.equal(next.status, 0, next.stderr);
  });

  test('cli_reindex_honours_pending_recovery_on_supported_platforms', () => {
    const root = tempDir();
    const service = testService({ root, agentId: 'agent_a' });
    service.init();
    const card = service.create({ contentClass: 'distilled', kind: 'event', title: 'pending', body: 'body' });
    const staged = stageDeletion(service.store, card.meta.id);
    const result = run(root, ['reindex', '--agent', 'agent_a']);
    if (nodeFsOps.durability().dirSync === 'unsupported') {
      assert.equal(result.status, 1, result.stderr);
      assert.match(result.stderr, /DURABILITY_LIMITED/);
      assert.equal(readDeletionJournal(service.store).length, 1);
      assert.equal(existsSync(staged.quarantinePath), true);
      return;
    }
    assert.equal(result.status, 0, result.stderr);
    assert.equal(existsSync(card.filePath), true);
  });

  test('cli_reindex_uses_the_locked_service_entry', () => {
    const root = tempDir();
    const service = testService({ root, agentId: 'agent_a' });
    service.init();
    service.create({ contentClass: 'distilled', kind: 'event', title: 'card', body: 'body' });
    const result = run(root, ['reindex', '--agent', 'agent_a']);
    assert.equal(result.status, 0, result.stderr);
    assert.match(result.stdout, /entries=1/);
  });
});

import assert from 'node:assert/strict';
import {
  chmodSync,
  existsSync,
  linkSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  renameSync,
  rmSync,
  statSync,
  symlinkSync,
  truncateSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';
import { after, describe, test } from 'node:test';
import {
  createFaultFsOps,
  nodeFsOps,
  TOMBSTONE_MAX_BYTES,
} from '../src/core/fsops.ts';
import type { DurabilityCapabilities, FsOpsV1b } from '../src/core/fsops.ts';
import { syncDirectory } from '../src/core/fs-safe.ts';
import { AgentLock } from '../src/core/lock.ts';
import { MemoryService } from '../src/core/memory-service.ts';
import { stageDeletion, readDeletionJournal } from '../src/storage/deletion.ts';
import { LocalMemoryStore } from '../src/storage/local-store.ts';
import { testService } from '../support/service-fixture.ts';
import { testFsOps } from '../support/fsops-fixture.ts';

const dirs: string[] = [];

function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'acm-fsops-v1b-'));
  dirs.push(dir);
  return dir;
}

after(() => {
  for (const dir of dirs) rmSync(dir, { recursive: true, force: true });
});

function caps(dirSync: 'supported' | 'unsupported'): DurabilityCapabilities {
  return { fileFsync: true, dirSync, platform: 'other' };
}

function withDurability(
  dirSync: 'supported' | 'unsupported',
  fsyncDir: (path: string) => void = () => {},
): FsOpsV1b {
  return {
    ...nodeFsOps,
    durability: () => caps(dirSync),
    fsyncDir,
  };
}

describe('FsOpsV1b', () => {
  test('stat_realpath_mkdir_and_sorted_readdir', () => {
    const dir = tempDir();
    const a = join(dir, 'b-dir');
    const b = join(dir, 'a-dir');
    nodeFsOps.mkdir(a, 0o700);
    nodeFsOps.mkdir(b, 0o700);
    writeFileSync(join(dir, 'z.txt'), 'z');
    writeFileSync(join(dir, 'a.txt'), 'a');
    assert.deepEqual(nodeFsOps.readdir(dir), ['a-dir', 'a.txt', 'b-dir', 'z.txt']);
    assert.equal(nodeFsOps.stat(a).isDirectory(), true);
    assert.equal(nodeFsOps.realpath(b), b);
  });

  test('openAppend_appends_and_close_verifies_identity', () => {
    const dir = tempDir();
    const file = join(dir, 'ledger.jsonl');
    const fd = nodeFsOps.openAppend(file, dir);
    try {
      nodeFsOps.write(fd, Buffer.from('line1\n'), 0, 6);
      nodeFsOps.fsync(fd);
    } finally {
      nodeFsOps.close(fd);
    }
    const fd2 = nodeFsOps.openAppend(file, dir);
    try {
      nodeFsOps.write(fd2, Buffer.from('line2\n'), 0, 6);
      nodeFsOps.fsync(fd2);
    } finally {
      nodeFsOps.close(fd2);
    }
    assert.equal(readFileSync(file, 'utf8'), 'line1\nline2\n');
  });

  test('openAppend_rejects_hardlink_and_oversized_ledger', () => {
    const dir = tempDir();
    const file = join(dir, 'ledger.jsonl');
    writeFileSync(file, 'x');
    const linked = join(dir, 'linked.jsonl');
    linkSync(file, linked);
    assert.throws(() => nodeFsOps.openAppend(file, dir), { name: 'SecurityError' });

    const big = join(dir, 'big.jsonl');
    writeFileSync(big, '');
    truncateSync(big, TOMBSTONE_MAX_BYTES + 1);
    assert.throws(() => nodeFsOps.openAppend(big, dir), { name: 'SecurityError' });
  });

  test('openAppend_rejects_symlink_when_platform_allows', (t) => {
    const dir = tempDir();
    const target = join(dir, 'target');
    const link = join(dir, 'link');
    writeFileSync(target, 'x');
    try {
      symlinkSync(target, link, 'file');
    } catch {
      return t.skip('cannot create file symlinks here');
    }
    assert.throws(() => nodeFsOps.openAppend(link, dir), { name: 'SecurityError' });
  });

  test('durability_probe_is_cached', () => {
    assert.equal(nodeFsOps.durability(), nodeFsOps.durability());
  });

  test('durability_supported_and_unsupported_are_distinct', () => {
    assert.equal(nodeFsOps.durability().fileFsync, true);
    assert.equal(syncDirectory(withDurability('unsupported'), tempDir()), 'file_fsync_only');
    assert.equal(syncDirectory(withDurability('supported'), tempDir()), 'dir_sync');
    assert.throws(
      () =>
        syncDirectory(
          withDurability('supported', () => {
            throw Object.assign(new Error('EPERM'), { code: 'EPERM' });
          }),
          tempDir(),
        ),
      /EPERM/,
    );
  });

  test('fault_injection_counts_new_operations', () => {
    const ops = createFaultFsOps(nodeFsOps, [{ op: 'stat', at: 1 }]);
    assert.throws(() => ops.stat(tempDir()), { code: 'EIO' });
    assert.equal(ops.calls.stat, 1);
  });

  test('clock_txid_nonce_can_be_injected', () => {
    const now = new Date('2026-11-18T00:00:00.000Z');
    const ops: FsOpsV1b = {
      ...nodeFsOps,
      clock: () => now,
      newTxid: () => 'del-test-00000000',
      nonce: () => '0011223344556677',
    };
    assert.equal(ops.clock().toISOString(), '2026-11-18T00:00:00.000Z');
    assert.equal(ops.newTxid(now), 'del-test-00000000');
    assert.equal(ops.nonce(), '0011223344556677');
  });

  test('crash_harness_child_exits_and_line_survives', () => {
    const dir = tempDir();
    const target = join(dir, 'ledger.jsonl');
    const child = join(process.cwd(), 'support', 'crash-child.ts');
    const result = spawnSync(
      process.execPath,
      [child, target, 'deletion:tombstone-durable'],
      { encoding: 'utf8', env: { ...process.env } },
    );
    assert.ok(
      result.status === 99 || result.signal === 'SIGKILL',
      `child must die at the checkpoint: ${result.status ?? result.signal}`,
    );
    assert.equal(readFileSync(target, 'utf8'), 'crash-harness-line\n');
    const normal = spawnSync(process.execPath, [child, target], {
      encoding: 'utf8',
      env: { ...process.env },
    });
    assert.equal(normal.status, 0, normal.stderr);
    assert.equal(readFileSync(target, 'utf8'), 'crash-harness-line\ncrash-harness-line\n');
  });

  test('openAppend_rejects_path_replacement_before_close', (t) => {
    const dir = tempDir();
    const file = join(dir, 'ledger.jsonl');
    const fd = nodeFsOps.openAppend(file, dir);
    try {
      nodeFsOps.write(fd, Buffer.from('old\n'), 0, 4);
      try {
        renameSync(file, join(dir, 'ledger.old'));
      } catch {
        return t.skip('cannot rename an open file in this environment');
      }
      writeFileSync(file, 'new\n');
      assert.throws(() => nodeFsOps.close(fd), { name: 'SecurityError' });
    } finally {
      try {
        nodeFsOps.close(fd);
      } catch {
        // Already closed after the identity failure.
      }
    }
  });

  test('deletion_rename_is_injected_through_store_fsops', () => {
    const root = tempDir();
    const service = testService({ root, agentId: 'agent_a' });
    service.init();
    const card = service.create({
      contentClass: 'distilled',
      kind: 'event',
      title: 'faulted delete',
      body: 'body',
    });
    const ops = createFaultFsOps(testFsOps, [{ op: 'rename', at: 2 }]);
    const lock = AgentLock.acquire(root);
    try {
      assert.throws(
        () =>
          new MemoryService({ root, agentId: 'agent_a', lock, fsOps: ops }).remove(card.meta.id),
        { code: 'EIO' },
      );
      assert.equal(existsSync(card.filePath), true);
      assert.equal(readdirSync(join(root, 'agents', 'agent_a', 'quarantine')).length, 0);
    } finally {
      lock.release();
    }
  });

  test('openAppend_requires_an_explicit_root', () => {
    const dir = tempDir();
    const file = join(dir, 'ledger.jsonl');
    assert.throws(
      () => (nodeFsOps.openAppend as unknown as (p: string) => number)(file),
      { name: 'SecurityError' },
    );
    assert.throws(() => nodeFsOps.openAppend(file, tempDir()), { name: 'SecurityError' });
  });

  test('openAppend_rejects_insecure_existing_mode_on_posix', (t) => {
    if (process.platform === 'win32') return t.skip('POSIX mode bits do not apply on Windows');
    const dir = tempDir();
    const file = join(dir, 'ledger.jsonl');
    writeFileSync(file, 'x');
    chmodSync(file, 0o644);
    assert.throws(() => nodeFsOps.openAppend(file, dir), { name: 'SecurityError' });
    chmodSync(file, 0o600);
    const fd = nodeFsOps.openAppend(file, dir);
    nodeFsOps.close(fd);
    assert.equal(statSync(file).mode & 0o777, 0o600);
  });

  test('openAppend_close_rejects_symlink_swap_to_original_inode', (t) => {
    const dir = tempDir();
    const file = join(dir, 'ledger.jsonl');
    const actual = join(dir, 'ledger.actual');
    const fd = nodeFsOps.openAppend(file, dir);
    nodeFsOps.write(fd, Buffer.from('x\n'), 0, 2);
    try {
      renameSync(file, actual);
    } catch {
      nodeFsOps.close(fd);
      return t.skip('cannot rename an open file in this environment');
    }
    try {
      symlinkSync(actual, file, 'file');
    } catch {
      try {
        nodeFsOps.close(fd);
      } catch {
        // The path is already missing after the rename; close may reject it.
      }
      return t.skip('cannot create file symlinks here');
    }
    assert.throws(() => nodeFsOps.close(fd), { name: 'SecurityError' });
  });

  for (const syncCall of [2, 3]) {
    test(`stageDeletion_preserves_journal_when_fsyncDir_fails_at_call_${syncCall}`, () => {
      const root = tempDir();
      const service = testService({ root, agentId: 'agent_a' });
      service.init();
      const card = service.create({
        contentClass: 'distilled',
        kind: 'event',
        title: 'sync failure',
        body: 'body',
      });
      const ops = createFaultFsOps(testFsOps, [{ op: 'fsyncDir', at: syncCall }]);
      const lock = AgentLock.acquire(root);
      try {
        assert.throws(
          () => new MemoryService({ root, agentId: 'agent_a', lock, fsOps: ops }).remove(card.meta.id),
          { code: 'RECOVERY_INCOMPLETE' },
        );
        assert.equal(existsSync(card.filePath), false);
        assert.equal(readDeletionJournal(service.store).length, 1);
        const quarantine = readdirSync(join(root, 'agents', 'agent_a', 'quarantine'));
        assert.equal(quarantine.length, 1);
      } finally {
        lock.release();
      }
      const recoveryLock = AgentLock.acquire(root);
      try {
        const recovered = new MemoryService({
          root,
          agentId: 'agent_a',
          lock: recoveryLock,
          fsOps: testFsOps,
        });
        recovered.recoverDeletions();
      } finally {
        recoveryLock.release();
      }
      assert.equal(existsSync(card.filePath), true);
      assert.equal(readDeletionJournal(service.store).length, 0);
    });
  }

  test('openAppend_close_rejects_parent_directory_symlink_swap', (t) => {
    const base = tempDir();
    const root = join(base, 'root');
    const outside = join(base, 'outside');
    const sub = join(root, 'sub');
    mkdirSync(root);
    mkdirSync(outside);
    mkdirSync(sub);
    const file = join(sub, 'ledger.jsonl');
    const fd = nodeFsOps.openAppend(file, root);
    nodeFsOps.write(fd, Buffer.from('x\n'), 0, 2);
    try {
      renameSync(sub, join(outside, 'sub'));
    } catch {
      try { nodeFsOps.close(fd); } catch { /* missing path after rename */ }
      return t.skip('cannot rename an open directory here');
    }
    try {
      symlinkSync(join(outside, 'sub'), sub, 'dir');
    } catch {
      try { nodeFsOps.close(fd); } catch { /* parent missing */ }
      return t.skip('cannot create directory symlinks here');
    }
    assert.throws(() => nodeFsOps.close(fd), { name: 'SecurityError' });
  });

  test('deletion_is_refused_when_directory_sync_is_unsupported', () => {
    const root = tempDir();
    const unsupported: FsOpsV1b = {
      ...nodeFsOps,
      durability: () => ({ fileFsync: true, dirSync: 'unsupported', platform: 'win32' }),
    };
    const service = testService({ root, agentId: 'agent_a', fsOps: unsupported });
    service.init();
    const card = service.create({
      contentClass: 'distilled',
      kind: 'event',
      title: 'must stay',
      body: 'body',
    });
    assert.throws(() => service.remove(card.meta.id), { code: 'DURABILITY_LIMITED' });
    assert.equal(existsSync(card.filePath), true);
    assert.deepEqual(readDeletionJournal(service.store), []);
  });

  test('recovery_refuses_to_touch_pending_evidence_when_unsupported', () => {
    const root = tempDir();
    const supported = testService({ root, agentId: 'agent_a' });
    supported.init();
    const card = supported.create({
      contentClass: 'distilled',
      kind: 'event',
      title: 'pending',
      body: 'body',
    });
    const staged = stageDeletion(supported.store, card.meta.id);
    const unsupported: FsOpsV1b = {
      ...nodeFsOps,
      durability: () => ({ fileFsync: true, dirSync: 'unsupported', platform: 'win32' }),
    };
    const lock = AgentLock.acquire(root);
    try {
      const service = new MemoryService({ root, agentId: 'agent_a', lock, fsOps: unsupported });
      assert.throws(() => service.recoverDeletions(), { code: 'DURABILITY_LIMITED' });
      assert.equal(readDeletionJournal(supported.store).length, 1);
      assert.equal(existsSync(staged.quarantinePath), true);
      assert.equal(existsSync(card.filePath), false);
    } finally {
      lock.release();
    }
  });

  test('scan_uses_the_injected_readdir', () => {
    const root = tempDir();
    const service = testService({ root, agentId: 'agent_a' });
    service.init();
    service.create({ contentClass: 'distilled', kind: 'event', title: 'card', body: 'body' });
    const ops = createFaultFsOps(testFsOps, [{ op: 'readdir', at: 1 }]);
    const store = new LocalMemoryStore(root, 'agent_a', { fsOps: ops });
    assert.throws(() => store.scan(), { code: 'EIO' });
    assert.equal(ops.calls.readdir, 1);
  });

  test('scan_uses_the_injected_open_read', () => {
    const root = tempDir();
    const service = testService({ root, agentId: 'agent_a' });
    service.init();
    service.create({ contentClass: 'distilled', kind: 'event', title: 'card', body: 'body' });
    const ops = createFaultFsOps(testFsOps, [{ op: 'openRead', at: 1 }]);
    const store = new LocalMemoryStore(root, 'agent_a', { fsOps: ops });
    assert.throws(() => store.scan(), { code: 'EIO' });
    assert.equal(ops.calls.openRead, 1);
  });

  test('remove_aborts_before_staging_when_scan_readdir_fails', () => {
    const root = tempDir();
    const service = testService({ root, agentId: 'agent_a' });
    service.init();
    const card = service.create({
      contentClass: 'distilled',
      kind: 'event',
      title: 'scan fault',
      body: 'body',
    });
    const ops = createFaultFsOps(testFsOps, [{ op: 'readdir', at: 1 }]);
    const lock = AgentLock.acquire(root);
    try {
      assert.throws(
        () => new MemoryService({ root, agentId: 'agent_a', lock, fsOps: ops }).remove(card.meta.id),
        { code: 'EIO' },
      );
      assert.equal(existsSync(card.filePath), true);
      assert.deepEqual(readDeletionJournal(service.store), []);
    } finally {
      lock.release();
    }
  });
});

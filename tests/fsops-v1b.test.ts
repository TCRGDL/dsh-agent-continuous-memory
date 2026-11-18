import assert from 'node:assert/strict';
import {
  existsSync,
  linkSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  renameSync,
  rmSync,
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
import { testService } from '../support/service-fixture.ts';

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
    const ops = createFaultFsOps(nodeFsOps, [{ op: 'rename', at: 2 }]);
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
});

import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, describe, test } from 'node:test';
import { createFaultFsOps, nodeFsOps } from '../src/core/fsops.ts';
import { readFileVerified, writeExclusive, writeFileAtomic } from '../src/core/fs-safe.ts';
import { MemoryService } from '../src/core/memory-service.ts';
import { testService } from '../support/service-fixture.ts';
import { LocalMemoryStore } from '../src/storage/local-store.ts';
import { loadIndex } from '../src/indexing/indexer.ts';

const dirs: string[] = [];

function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'acm-fsops-'));
  dirs.push(dir);
  return dir;
}

after(() => {
  for (const dir of dirs) rmSync(dir, { recursive: true, force: true });
});

function ioError(message: string): NodeJS.ErrnoException {
  const error = new Error(message) as NodeJS.ErrnoException;
  error.code = 'EIO';
  return error;
}

describe('FsOps seam', () => {
  test('fault_injection_fires_on_the_nth_call_only', () => {
    const dir = tempDir();
    const file = join(dir, 'x.txt');
    writeFileSync(file, 'x');

    const ops = createFaultFsOps(nodeFsOps, [
      { op: 'lstat', at: 2, error: ioError('injected lstat failure') },
    ]);

    assert.equal(ops.lstat(file).isFile(), true);
    assert.throws(() => ops.lstat(file), { code: 'EIO' });
    assert.equal(ops.lstat(file).isFile(), true, 'the fault is consumed exactly once');
    assert.equal(ops.calls.lstat, 3);
  });

  test('fault_plan_does_not_leak_between_operations', () => {
    const dir = tempDir();
    const ops = createFaultFsOps(nodeFsOps, [
      { op: 'write', at: 2, error: ioError('injected write failure') },
    ]);

    const first = join(dir, 'a.txt');
    assert.ok(writeExclusive(first, 'a', ops), 'first write goes through');
    assert.equal(ops.calls.write, 1);

    // Calls to other operations must not advance the `write` counter.
    ops.lstat(first);
    ops.lstat(first);
    assert.equal(ops.calls.write, 1);

    const second = join(dir, 'b.txt');
    assert.throws(() => writeExclusive(second, 'b', ops), { code: 'EIO' });
    assert.equal(existsSync(second), false, 'the failed file is cleaned up');
    assert.equal(readFileSync(first, 'utf8'), 'a', 'the earlier file is untouched');
  });

  test('write_file_atomic_cleans_temp_when_rename_fails', () => {
    const dir = tempDir();
    const ops = createFaultFsOps(nodeFsOps, [
      { op: 'rename', at: 1, error: ioError('injected rename failure') },
    ]);

    assert.throws(() => writeFileAtomic(dir, 'index.json', 'payload', ops), { code: 'EIO' });

    assert.equal(existsSync(join(dir, 'index.json')), false);
    assert.deepEqual(
      readdirSync(dir).filter((name) => name.endsWith('.tmp')),
      [],
      'a failed replace must not leave its temporary file behind',
    );
  });

  test('write_exclusive_removes_owned_file_when_fsync_fails', () => {
    const dir = tempDir();
    const file = join(dir, 'card.md');
    const ops = createFaultFsOps(nodeFsOps, [
      { op: 'fsync', at: 1, error: ioError('injected fsync failure') },
    ]);

    assert.throws(() => writeExclusive(file, 'content', ops), { code: 'EIO' });
    assert.equal(existsSync(file), false, 'a card that never reached disk must not remain');
  });

  test('create_with_failing_open_leaves_no_card', () => {
    const root = tempDir();
    const ops = createFaultFsOps(nodeFsOps, [
      { op: 'openExclusive', at: 1, error: ioError('injected open failure') },
    ]);
    const service = testService({ root, agentId: 'agent_a', fsOps: ops });
    service.init();

    assert.throws(
      () =>
        service.create({
          contentClass: 'distilled',
          kind: 'event',
          title: 'doomed',
          body: 'body',
        }),
      { code: 'EIO' },
    );
    assert.equal(service.list().length, 0, 'no card may appear after a failed open');

    // The fault was injected once: the next attempt uses the real filesystem.
    const card = service.create({
      contentClass: 'distilled',
      kind: 'event',
      title: 'retry',
      body: 'body',
    });
    assert.equal(service.read(card.meta.id).meta.id, card.meta.id);
  });

  test('create_with_failing_index_replace_rolls_back_the_card', () => {
    const root = tempDir();
    const ops = createFaultFsOps(nodeFsOps, [
      { op: 'rename', at: 1, error: ioError('injected index replace failure') },
    ]);
    const service = testService({ root, agentId: 'agent_a', fsOps: ops });
    service.init();

    assert.throws(
      () =>
        service.create({
          contentClass: 'distilled',
          kind: 'event',
          title: 'index fault',
          body: 'body',
        }),
      { code: 'EIO' },
    );

    // The card was written, the index replace failed, and rollback removed the
    // card it still owned: no half-committed memory may remain.
    assert.equal(service.list().length, 0);
    assert.deepEqual(
      readdirSync(service.store.memoriesDirPath()).filter((name) => name.endsWith('.tmp')),
      [],
    );
    assert.equal(existsSync(join(service.store.agentDirPath(), 'index.json')), false);
  });

  test('index_read_failure_propagates_from_injected_open_read', () => {
    const root = tempDir();
    const service = testService({ root, agentId: 'agent_a' });
    service.init();
    service.create({
      contentClass: 'distilled',
      kind: 'event',
      title: 'readable index',
      body: 'body',
    });

    const openFaults = createFaultFsOps(nodeFsOps, [
      { op: 'openRead', at: 1, error: ioError('injected openRead failure') },
    ]);
    const store = new LocalMemoryStore(root, 'agent_a', { fsOps: openFaults });
    assert.throws(() => loadIndex(store), { code: 'EIO' }, 'loadIndex must not bypass the seam');

    const readFaults = createFaultFsOps(nodeFsOps, [
      { op: 'readAll', at: 1, error: ioError('injected readAll failure') },
    ]);
    const readStore = new LocalMemoryStore(root, 'agent_a', { fsOps: readFaults });
    assert.throws(() => loadIndex(readStore), { code: 'EIO' });
  });

  test('production_fsops_round_trips_exclusive_write_and_verified_read', () => {
    const dir = tempDir();
    const file = join(dir, 'note.md');

    const identity = writeExclusive(file, 'hello', nodeFsOps);
    assert.ok(identity);
    assert.equal(readFileVerified(file, 'note', nodeFsOps).toString('utf8'), 'hello');

    assert.throws(() => writeExclusive(file, 'again', nodeFsOps), { code: 'EEXIST' });
    assert.equal(readFileVerified(file, 'note', nodeFsOps).toString('utf8'), 'hello');
  });
});

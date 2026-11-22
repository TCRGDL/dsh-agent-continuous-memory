import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, describe, test } from 'node:test';
import { rollbackOrReport } from '../src/core/write-safety.ts';
import { fileIdentity } from '../src/core/fs-safe.ts';

const dirs: string[] = [];

function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'acm-rollback-'));
  dirs.push(dir);
  return dir;
}

after(() => {
  for (const dir of dirs) rmSync(dir, { recursive: true, force: true });
});

describe('rollbackOrReport', () => {
  test('removes our own file and rethrows the original error', () => {
    const dir = tempDir();
    const file = join(dir, 'card.md');
    writeFileSync(file, 'content', 'utf8');

    const identity = fileIdentity(file);
    const cause = new Error('index write failed');

    assert.throws(
      () => rollbackOrReport(file, identity, 'mem-20260101-000000-aaaa00', cause),
      (error: Error) => error === cause,
    );
    assert.equal(existsSync(file), false);
  });

  test('reports a partial commit when the file was replaced', () => {
    const dir = tempDir();
    const file = join(dir, 'card.md');
    writeFileSync(file, 'ours', 'utf8');
    const identity = fileIdentity(file);

    // Replace the file: park the original first so its inode is not freed and
    // cannot be reused for the replacement on Linux.
    const parked = `${file}.parked`;
    renameSync(file, parked);
    writeFileSync(file, 'someone else', 'utf8');

    assert.throws(
      () => rollbackOrReport(file, identity, 'mem-20260101-000000-bbbb00', new Error('boom')),
      (error: Error & { memoryId?: string }) =>
        error.name === 'PartialCommitError' && error.memoryId === 'mem-20260101-000000-bbbb00',
    );
    assert.equal(readFileSync(file, 'utf8'), 'someone else', 'replacement must survive');
  });

  test('reports a partial commit when there is no identity at all', () => {
    const dir = tempDir();
    const file = join(dir, 'card.md');
    writeFileSync(file, 'content', 'utf8');

    assert.throws(
      () => rollbackOrReport(file, null, 'mem-20260101-000000-cccc00', new Error('boom')),
      { name: 'PartialCommitError' },
    );
    assert.equal(readFileSync(file, 'utf8'), 'content');
  });
});

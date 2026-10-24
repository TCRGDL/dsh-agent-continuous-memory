import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, describe, test } from 'node:test';
import { writeExclusive } from '../src/core/fs-safe.ts';

const dirs: string[] = [];

function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'acm-fssafe-'));
  dirs.push(dir);
  return dir;
}

after(() => {
  for (const dir of dirs) rmSync(dir, { recursive: true, force: true });
});

describe('writeExclusive', () => {
  test('writes every byte of a multi-megabyte payload', () => {
    const dir = tempDir();
    const file = join(dir, 'large.bin');
    const data = Buffer.alloc(4 * 1024 * 1024, 0x5a);

    writeExclusive(file, data);

    const written = readFileSync(file);
    assert.equal(written.length, data.length);
    assert.ok(written.equals(data), 'content must match byte for byte');
  });

  test('writes all bytes of a multibyte string', () => {
    const dir = tempDir();
    const file = join(dir, 'text.md');
    const text = '记忆卡：中文与 emoji 🐟 混合'.repeat(2000);

    writeExclusive(file, text);

    const bytes = readFileSync(file);
    assert.equal(bytes.length, Buffer.byteLength(text, 'utf8'));
    assert.equal(bytes.toString('utf8'), text);
  });

  test('refuses to overwrite an existing file', () => {
    const dir = tempDir();
    const file = join(dir, 'taken.txt');
    writeExclusive(file, 'first');

    assert.throws(
      () => writeExclusive(file, 'second'),
      (error: NodeJS.ErrnoException) => error.code === 'EEXIST',
    );
    assert.equal(readFileSync(file, 'utf8'), 'first');
  });

  test('does not leave a file behind when the target directory is missing', () => {
    const dir = tempDir();
    const file = join(dir, 'missing', 'x.txt');
    assert.throws(() => writeExclusive(file, 'data'));
    assert.equal(existsSync(file), false);
  });
});

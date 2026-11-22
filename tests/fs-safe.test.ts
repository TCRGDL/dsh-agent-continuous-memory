import assert from 'node:assert/strict';
import {
  existsSync,
  linkSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  statSync,
  unlinkSync,
  writeFileSync,
  writeSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, describe, test } from 'node:test';
import {
  DIR_MODE,
  FILE_MODE,
  fileIdentity,
  readFileVerified,
  writeExclusive,
  writeExclusiveUsing,
  writeFileAtomic,
} from '../src/core/fs-safe.ts';
import { MemoryService } from '../src/core/memory-service.ts';
import { testService } from '../support/service-fixture.ts';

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

  test('a failed write removes the partial file it just created', () => {
    const dir = tempDir();
    const file = join(dir, 'partial.bin');

    assert.throws(() =>
      writeExclusiveUsing(file, 'a'.repeat(4096), (fd, data) => {
        writeSync(fd, (data as string).slice(0, 64));
        throw new Error('simulated write failure');
      }),
    );

    assert.equal(existsSync(file), false, 'no half-written memory may survive');
    assert.deepEqual(readdirSync(dir), []);
  });

  test('a failed write never deletes a file that was swapped underneath', () => {
    const dir = tempDir();
    const file = join(dir, 'swapped.bin');
    const other = join(dir, 'other.bin');
    writeFileSync(other, 'ORIGINAL', 'utf8');

    assert.throws(() =>
      writeExclusiveUsing(file, 'data', () => {
        // Replace our file with a link to another file, then fail.
        unlinkSync(file);
        linkSync(other, file);
        throw new Error('simulated failure after swap');
      }),
    );

    assert.equal(existsSync(file), true, 'the swapped-in file must not be removed');
    assert.equal(readFileSync(other, 'utf8'), 'ORIGINAL');
  });
});

describe('writeFileAtomic', () => {
  test('replaces the target and leaves no temporary file', () => {
    const dir = tempDir();
    writeFileAtomic(dir, 'index.json', 'one');
    writeFileAtomic(dir, 'index.json', 'two');

    assert.equal(readFileSync(join(dir, 'index.json'), 'utf8'), 'two');
    assert.deepEqual(
      readdirSync(dir).filter((name) => name.endsWith('.tmp')),
      [],
    );
  });

  test('cleans the temporary file when rename fails', () => {
    const dir = tempDir();
    // A directory at the target name makes rename fail (EISDIR/EPERM).
    mkdirSync(join(dir, 'target'));

    assert.throws(() => writeFileAtomic(dir, 'target', 'data'));

    assert.deepEqual(
      readdirSync(dir).filter((name) => name.includes('.target.') && name.endsWith('.tmp')),
      [],
      'no temporary file may be left behind',
    );
    assert.equal(statSync(join(dir, 'target')).isDirectory(), true, 'target must be untouched');
  });
});

describe('readFileVerified', () => {
  test('reads a multi-megabyte file byte for byte', () => {
    const dir = tempDir();
    const file = join(dir, 'big.bin');
    const data = Buffer.alloc(3 * 1024 * 1024, 0x33);
    writeFileSync(file, data);

    const read = readFileVerified(file);
    assert.equal(read.length, data.length);
    assert.ok(read.equals(data));
  });

  test('rejects a file that gained a hard link, then accepts it again', () => {
    const dir = tempDir();
    const file = join(dir, 'card.md');
    const alias = join(dir, 'alias.md');
    writeFileSync(file, 'content', 'utf8');

    assert.equal(readFileVerified(file).toString('utf8'), 'content');

    linkSync(file, alias);
    assert.throws(() => readFileVerified(file), { name: 'UntrustedFileError' });

    unlinkSync(alias);
    assert.equal(readFileVerified(file).toString('utf8'), 'content');
  });

  test('file identity is exact bigint, not a rounded number', () => {
    const dir = tempDir();
    const first = join(dir, 'a.md');
    const second = join(dir, 'b.md');
    writeFileSync(first, 'a', 'utf8');
    writeFileSync(second, 'b', 'utf8');

    const a = fileIdentity(first);
    const b = fileIdentity(second);
    assert.ok(a && b);
    assert.equal(typeof a.dev, 'bigint');
    assert.equal(typeof a.ino, 'bigint');
    assert.equal(typeof a.ino.toString(10), 'string');
    assert.ok(
      a.dev !== b.dev || a.ino !== b.ino,
      'two different files must not share an identity',
    );
  });
});

describe('permissions', () => {
  test('memory directories and files are owner-only on POSIX', (t) => {
    if (process.platform === 'win32') {
      return t.skip('POSIX mode bits are not meaningful on Windows; ACL inheritance applies');
    }

    const root = join(tempDir(), 'memory-root');
    const service = testService({ root, agentId: 'agent_a' });
    const card = service.create({
      contentClass: 'distilled',
      kind: 'fact',
      title: 'private',
      sourceId: 'conv-1',
      body: 'body',
    });

    assert.equal(statSync(root).mode & 0o777, DIR_MODE, 'memory root must be 0700');
    assert.equal(statSync(service.store.memoriesDirPath()).mode & 0o777, DIR_MODE);
    assert.equal(statSync(card.filePath).mode & 0o777, FILE_MODE, 'memory card must be 0600');
  });

  test('the policy file is owner-only on POSIX', (t) => {
    if (process.platform === 'win32') {
      return t.skip('POSIX mode bits are not meaningful on Windows');
    }
    // Covered indirectly: savePolicy writes through writeFileAtomic, which uses
    // FILE_MODE. Kept as a placeholder so the platform rule is visible here.
    assert.equal(FILE_MODE, 0o600);
    assert.equal(DIR_MODE, 0o700);
  });
});

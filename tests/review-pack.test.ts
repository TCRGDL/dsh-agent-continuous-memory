import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, describe, test } from 'node:test';
import { buildReviewPack, exclusionReason, scanText } from '../src/review/review-pack.ts';
import { listZipEntries } from '../src/review/zip.ts';
import { isInside } from '../src/core/access-policy.ts';

const roots: string[] = [];

function workspace(): { project: string; memory: string; out: string } {
  const base = mkdtempSync(join(tmpdir(), 'acm-pack-'));
  roots.push(base);
  const project = join(base, 'AgentProject');
  const memory = join(base, 'AgentMemory');
  const out = join(base, 'review_outbox');
  mkdirSync(join(project, 'src'), { recursive: true });
  mkdirSync(memory, { recursive: true });
  writeFileSync(join(project, 'src', 'store.ts'), 'export const answer = 42;\n', 'utf8');
  writeFileSync(join(project, 'src', 'store.test.ts'), '// test file\n', 'utf8');
  writeFileSync(join(project, '.env'), 'API_KEY=not-a-real-key\n', 'utf8');
  mkdirSync(join(project, 'AgentMemory'), { recursive: true });
  writeFileSync(join(project, 'AgentMemory', 'secret.md'), 'private\n', 'utf8');
  return { project, memory, out };
}

after(() => {
  for (const dir of roots) rmSync(dir, { recursive: true, force: true });
});

describe('review packer', () => {
  test('packs only the selected files and verifies the real zip entries', () => {
    const { project, memory, out } = workspace();

    const result = buildReviewPack({
      projectRoot: project,
      outputDir: out,
      memoryRoot: memory,
      include: ['src'],
      reviewMarkdown: '## 目标\n检查记忆模块。',
      testResults: 'ok 3 tests',
    });

    assert.ok(existsSync(result.zipPath));
    assert.match(result.zipPath, /review_package_\d{8}_001\.zip$/);
    assert.deepEqual([...result.zipEntries].sort(), [
      'MANIFEST.json',
      'REVIEW.md',
      'changed_files/src/store.test.ts',
      'changed_files/src/store.ts',
      'test_results.txt',
    ]);

    const reopened = listZipEntries(readFileSync(result.zipPath));
    assert.deepEqual([...reopened].sort(), [...result.zipEntries].sort());
    assert.ok(!result.zipEntries.some((name) => name.includes('.env')));
    assert.ok(!result.zipEntries.some((name) => name.includes('AgentMemory')));
  });

  test('writes MANIFEST.json with per-file hash and a sidecar listing zip entries', () => {
    const { project, memory, out } = workspace();
    const result = buildReviewPack({
      projectRoot: project,
      outputDir: out,
      memoryRoot: memory,
      include: ['src/store.ts'],
      reviewMarkdown: 'review',
    });

    const sidecar = JSON.parse(readFileSync(result.sidecarPath, 'utf8'));
    assert.equal(sidecar.files.length, 1);
    assert.match(sidecar.files[0].sha256, /^[0-9a-f]{64}$/);
    assert.equal(sidecar.files[0].scan, 'clean');
    assert.ok(Array.isArray(sidecar.zip_entries));
    assert.ok(sidecar.zip_entries.includes('changed_files/src/store.ts'));
  });

  test('refuses to run when the memory root sits inside the packaging root', () => {
    const { project, out } = workspace();
    assert.throws(
      () =>
        buildReviewPack({
          projectRoot: project,
          outputDir: out,
          memoryRoot: join(project, 'AgentMemory'),
          include: ['src'],
          reviewMarkdown: 'x',
        }),
      { name: 'SecurityError' },
    );
  });

  test('refuses an explicitly included .env file', () => {
    const { project, memory, out } = workspace();
    assert.throws(
      () =>
        buildReviewPack({
          projectRoot: project,
          outputDir: out,
          memoryRoot: memory,
          include: ['.env'],
          reviewMarkdown: 'x',
        }),
      { name: 'SecurityError' },
    );
  });

  test('aborts on a credential-shaped string and writes no package', () => {
    const { project, memory, out } = workspace();
    // Built at run time so this repository never contains a literal key-shaped
    // string — otherwise the scanner (rightly) flags its own test fixture.
    const fakeKey = ['sk', 'live', 'abcdefghijklmnop123456'].join('-');
    const leakLine = ['const', 'api_key', '=', `"${fakeKey}"`, ';'].join(' ');
    writeFileSync(join(project, 'src', 'leak.ts'), `${leakLine}\n`, 'utf8');

    assert.throws(
      () =>
        buildReviewPack({
          projectRoot: project,
          outputDir: out,
          memoryRoot: memory,
          include: ['src/leak.ts'],
          reviewMarkdown: 'x',
        }),
      { name: 'SecurityError' },
    );
    assert.equal(existsSync(out), false);
  });

  test('allowSensitive packages a manually reviewed hit and marks it flagged', () => {
    const { project, memory, out } = workspace();
    const fakeToken = `ghp_${'a'.repeat(36)}`;
    const fixtureLine = ['const', 'token', '=', `"${fakeToken}"`, ';'].join(' ');
    writeFileSync(join(project, 'src', 'fixture.ts'), `${fixtureLine}\n`, 'utf8');

    const result = buildReviewPack({
      projectRoot: project,
      outputDir: out,
      memoryRoot: memory,
      include: ['src/fixture.ts'],
      reviewMarkdown: 'x',
      allowSensitive: true,
    });
    assert.equal(result.files.length, 1);
    assert.equal(result.files[0]!.scan, 'flagged');
    assert.deepEqual(result.files[0]!.findings, ['github-token', 'hardcoded-secret']);
  });

  test('sequence numbers increment per day', () => {
    const { project, memory, out } = workspace();
    const base = {
      projectRoot: project,
      outputDir: out,
      memoryRoot: memory,
      include: ['src/store.ts'],
      reviewMarkdown: 'x',
    };
    const first = buildReviewPack(base);
    const second = buildReviewPack(base);
    assert.match(first.zipPath, /_001\.zip$/);
    assert.match(second.zipPath, /_002\.zip$/);
  });

  test('exclusion rules and scanner are independently testable', () => {
    assert.equal(exclusionReason('src/.env'), 'env file');
    assert.equal(exclusionReason('AgentMemory/agents/a/memories/m.md'), 'memory directory');
    assert.equal(exclusionReason('node_modules/x/index.js'), 'dependencies');
    assert.equal(exclusionReason('review_outbox/review_package_1.zip'), 'review output');
    assert.equal(exclusionReason('.artifacts/test-output.txt'), 'review output');
    assert.equal(exclusionReason('src/store.ts'), null);

    assert.deepEqual(scanText('nothing here'), []);
    const keyHeader = `${'-----BEGIN'} ${'OPENSSH PRIVATE KEY-----'}`;
    assert.ok(scanText(keyHeader).includes('private-key-block'));
  });

  test('output directory may not live inside the memory root', () => {
    const { project, memory } = workspace();
    assert.throws(
      () =>
        buildReviewPack({
          projectRoot: project,
          outputDir: join(memory, 'review_outbox'),
          memoryRoot: memory,
          include: ['src'],
          reviewMarkdown: 'x',
        }),
      { name: 'SecurityError' },
    );
  });

  test('containment helper treats siblings as outside', () => {
    assert.equal(isInside('H:\\a\\b', 'H:\\a\\b\\c'), true);
    assert.equal(isInside('H:\\a\\b', 'H:\\a\\bc'), false);
  });
});

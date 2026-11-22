import assert from 'node:assert/strict';
import {
  existsSync,
  linkSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, describe, test } from 'node:test';
import { buildReviewPack, exclusionReason, scanText } from '../src/review/review-pack.ts';
import { listZipEntries } from '../src/review/zip.ts';
import { isInside } from '../src/core/access-policy.ts';

const roots: string[] = [];

function workspace(): { base: string; project: string; memory: string; out: string } {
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
  writeFileSync(join(memory, 'private.md'), 'private memory body\n', 'utf8');
  return { base, project, memory, out };
}

/** Junctions work without admin rights on Windows; symlinks need privileges. */
function linkDir(target: string, at: string): boolean {
  try {
    symlinkSync(target, at, process.platform === 'win32' ? 'junction' : 'dir');
    return true;
  } catch {
    return false;
  }
}

function linkFile(target: string, at: string): boolean {
  try {
    symlinkSync(target, at, 'file');
    return true;
  } catch {
    return false;
  }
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

  test('manifest carries hashes but no absolute local paths', () => {
    const { project, memory, out } = workspace();
    const result = buildReviewPack({
      projectRoot: project,
      outputDir: out,
      memoryRoot: memory,
      include: ['src/store.ts'],
      reviewMarkdown: 'review',
    });

    const sidecarText = readFileSync(result.sidecarPath, 'utf8');
    const sidecar = JSON.parse(sidecarText);
    assert.equal(sidecar.files.length, 1);
    assert.match(sidecar.files[0].sha256, /^[0-9a-f]{64}$/);
    assert.equal(sidecar.memory_root_excluded, true);
    assert.equal(sidecar.memory_root, undefined);
    assert.ok(!sidecarText.includes(memory), 'manifest must not leak the memory root path');
    assert.ok(!sidecarText.includes(project), 'manifest must not leak the project path');
    assert.ok(Array.isArray(sidecar.zip_entries));
  });

  test('refuses to run when the memory root sits inside the packaging root', () => {
    const { project, out } = workspace();
    assert.throws(
      () =>
        buildReviewPack({
          projectRoot: project,
          outputDir: out,
          memoryRoot: join(project, 'src'),
          include: ['src'],
          reviewMarkdown: 'x',
        }),
      { name: 'SecurityError' },
    );
  });

  test('refuses an explicitly included .env file and says so plainly', () => {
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
      (error: Error) => /excluded names cannot be packed/.test(error.message),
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

  test('scans REVIEW.md and test_results.txt, not just source files', () => {
    const { project, memory, out } = workspace();
    const fakeToken = `ghp_${'b'.repeat(36)}`;

    assert.throws(
      () =>
        buildReviewPack({
          projectRoot: project,
          outputDir: out,
          memoryRoot: memory,
          include: ['src/store.ts'],
          reviewMarkdown: `请审查，附带凭据 ${fakeToken}`,
        }),
      (error: Error) => /REVIEW\.md/.test(error.message),
    );

    // Same reasoning as above: assemble the header piecewise so the scanner does
    // not trip over this file itself.
    const cookieHeader = ['Cookie', ': ', 'session=', 'c'.repeat(30)].join('');

    assert.throws(
      () =>
        buildReviewPack({
          projectRoot: project,
          outputDir: out,
          memoryRoot: memory,
          include: ['src/store.ts'],
          reviewMarkdown: 'looks fine',
          testResults: `curl -H "${cookieHeader}"`,
        }),
      (error: Error) => /test_results\.txt/.test(error.message),
    );

    assert.equal(existsSync(out), false, 'no zip may be written when a scan fails');
  });

  test('rejects an oversized review description', () => {
    const { project, memory, out } = workspace();
    assert.throws(
      () =>
        buildReviewPack({
          projectRoot: project,
          outputDir: out,
          memoryRoot: memory,
          include: ['src/store.ts'],
          reviewMarkdown: 'a'.repeat(64 * 1024 + 10),
        }),
      { name: 'ValidationError' },
    );
  });

  test('refuses a directory link that points into the memory root', (t) => {
    const { project, memory, out } = workspace();
    const leak = join(project, 'leak');
    if (!linkDir(memory, leak)) return t.skip('cannot create directory links here');

    assert.throws(
      () =>
        buildReviewPack({
          projectRoot: project,
          outputDir: out,
          memoryRoot: memory,
          include: ['leak'],
          reviewMarkdown: 'x',
        }),
      { name: 'SecurityError' },
    );
    assert.equal(existsSync(out), false);
  });

  test('refuses a directory link that points outside the project', (t) => {
    const { base, project, memory, out } = workspace();
    const outside = join(base, 'outside');
    mkdirSync(outside, { recursive: true });
    writeFileSync(join(outside, 'note.md'), 'outside file\n', 'utf8');
    const leak = join(project, 'leak');
    if (!linkDir(outside, leak)) return t.skip('cannot create directory links here');

    assert.throws(
      () =>
        buildReviewPack({
          projectRoot: project,
          outputDir: out,
          memoryRoot: memory,
          include: ['leak'],
          reviewMarkdown: 'x',
        }),
      { name: 'SecurityError' },
    );
  });

  test('refuses a file link to a memory file', (t) => {
    const { project, memory, out } = workspace();
    const link = join(project, 'src', 'borrowed.md');
    if (!linkFile(join(memory, 'private.md'), link)) return t.skip('cannot create file links here');

    assert.throws(
      () =>
        buildReviewPack({
          projectRoot: project,
          outputDir: out,
          memoryRoot: memory,
          include: ['src/borrowed.md'],
          reviewMarkdown: 'x',
        }),
      { name: 'SecurityError' },
    );
  });

  test('refuses a hard link to a memory file', (t) => {
    const { project, memory, out } = workspace();
    const link = join(project, 'src', 'hard.md');
    try {
      linkSync(join(memory, 'private.md'), link);
    } catch {
      return t.skip('cannot create hard links on this filesystem');
    }

    assert.throws(
      () =>
        buildReviewPack({
          projectRoot: project,
          outputDir: out,
          memoryRoot: memory,
          include: ['src/hard.md'],
          reviewMarkdown: 'x',
        }),
      (error: Error) => /hard links/.test(error.message),
    );
  });

  test('refuses an output path that passes through a link into the memory root', (t) => {
    const { project, memory } = workspace();
    const link = join(project, 'link');
    if (!linkDir(memory, link)) return t.skip('cannot create directory links here');

    assert.throws(
      () =>
        buildReviewPack({
          projectRoot: project,
          outputDir: join(link, 'nested', 'out'),
          memoryRoot: memory,
          include: ['src/store.ts'],
          reviewMarkdown: 'x',
        }),
      { name: 'SecurityError' },
    );

    assert.equal(
      existsSync(join(memory, 'nested')),
      false,
      'no directory may be created inside the memory root',
    );
  });

  test('never overwrites a planted sidecar manifest', (t) => {
    const { base, project, memory, out } = workspace();
    const now = new Date(2026, 9, 23, 12, 0, 0);
    const stamp = '20261023';
    mkdirSync(out, { recursive: true });

    const victim = join(base, 'victim.json');
    writeFileSync(victim, 'ORIGINAL', 'utf8');
    const planted = join(out, `review_package_${stamp}_001.manifest.json`);
    try {
      linkSync(victim, planted);
    } catch {
      return t.skip('cannot create hard links here');
    }

    const result = buildReviewPack({
      projectRoot: project,
      outputDir: out,
      memoryRoot: memory,
      include: ['src/store.ts'],
      reviewMarkdown: 'x',
      now,
    });

    assert.equal(readFileSync(victim, 'utf8'), 'ORIGINAL');
    assert.match(result.zipPath, /_002\.zip$/);
  });

  test('refuses an output directory that is a link into the memory root', (t) => {
    const { base, project, memory } = workspace();
    const linkedOut = join(base, 'linked_out');
    if (!linkDir(memory, linkedOut)) return t.skip('cannot create directory links here');

    assert.throws(
      () =>
        buildReviewPack({
          projectRoot: project,
          outputDir: linkedOut,
          memoryRoot: memory,
          include: ['src/store.ts'],
          reviewMarkdown: 'x',
        }),
      { name: 'SecurityError' },
    );
  });

  test('allowlists one reviewed hit and marks it flagged in the manifest', () => {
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
      sensitiveAllowlist: { paths: ['src/fixture.ts'], reason: 'deliberate test fixture' },
    });
    assert.equal(result.files.length, 1);
    assert.equal(result.files[0]!.scan, 'flagged');
    assert.deepEqual(result.files[0]!.findings, ['github-token', 'hardcoded-secret']);

    const sidecar = JSON.parse(readFileSync(result.sidecarPath, 'utf8'));
    assert.equal(sidecar.sensitive_allowlisted[0].path, 'src/fixture.ts');
    assert.equal(sidecar.sensitive_allowlisted[0].reason, 'deliberate test fixture');
  });

  test('an allowlist that does not cover the hit is still a failure', () => {
    const { project, memory, out } = workspace();
    const fakeToken = `ghp_${'c'.repeat(36)}`;
    const fixtureLine = ['const', 'token', '=', `"${fakeToken}"`, ';'].join(' ');
    writeFileSync(join(project, 'src', 'fixture.ts'), `${fixtureLine}\n`, 'utf8');

    assert.throws(
      () =>
        buildReviewPack({
          projectRoot: project,
          outputDir: out,
          memoryRoot: memory,
          include: ['src/fixture.ts'],
          reviewMarkdown: 'x',
          sensitiveAllowlist: { paths: ['src/other.ts'], reason: 'wrong path' },
        }),
      { name: 'SecurityError' },
    );
  });

  test('an allowlist without a reason is rejected', () => {
    const { project, memory, out } = workspace();
    assert.throws(
      () =>
        buildReviewPack({
          projectRoot: project,
          outputDir: out,
          memoryRoot: memory,
          include: ['src/store.ts'],
          reviewMarkdown: 'x',
          sensitiveAllowlist: { paths: ['src/store.ts'], reason: '  ' },
        }),
      { name: 'ValidationError' },
    );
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
    assert.equal(exclusionReason('agentmemory/agents/a/x.md'), 'memory directory');
    assert.equal(exclusionReason('AGENTMEMORY/x.md'), 'memory directory');
    assert.equal(exclusionReason('agents/agent_a/quarantine/x.md'), 'quarantine');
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
    const { base } = workspace();
    assert.equal(isInside(base, join(base, 'child')), true);
    assert.equal(isInside(base, `${base}-sibling`), false);
  });

  test('windows drive-letter semantics', (t) => {
    if (process.platform !== 'win32') return t.skip('windows-only path semantics');
    assert.equal(isInside('H:\\a\\b', 'H:\\a\\b\\c'), true);
    assert.equal(isInside('H:\\a\\b', 'H:\\a\\bc'), false);
  });
});

import assert from 'node:assert/strict';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, describe, test } from 'node:test';
import { MemoryService } from '../src/core/memory-service.ts';
import { fileIdentity } from '../src/core/fs-safe.ts';
import { readDeletionJournal } from '../src/storage/deletion.ts';
import type { DeletionRecord } from '../src/storage/deletion.ts';

const dirs: string[] = [];

function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'acm-recovery-'));
  dirs.push(dir);
  return dir;
}

after(() => {
  for (const dir of dirs) rmSync(dir, { recursive: true, force: true });
});

interface Fixture {
  service: MemoryService;
  memoryId: string;
  filePath: string;
  journalPath: string;
}

function fixture(): Fixture {
  const service = new MemoryService({ root: tempDir(), agentId: 'agent_a' });
  const card = service.create({
    contentClass: 'distilled',
    kind: 'fact',
    title: 'recoverable',
    sourceId: 'c',
    body: 'x',
  });
  return {
    service,
    memoryId: card.meta.id,
    filePath: card.filePath,
    journalPath: join(service.store.agentDirPath(), 'deletion-journal.json'),
  };
}

function recordFor(f: Fixture, overrides: Partial<DeletionRecord> = {}): DeletionRecord {
  const identity = fileIdentity(f.filePath);
  assert.ok(identity, 'fixture card must exist');
  const txid = 'del-abc123-0011aabb';
  return {
    txid,
    memoryId: f.memoryId,
    originalName: `${f.memoryId}.md`,
    quarantineName: `${f.memoryId}.${txid}.md`,
    dev: identity.dev,
    ino: identity.ino,
    phase: 'staged',
    stagedAt: new Date().toISOString(),
    ...overrides,
  };
}

function writeJournal(f: Fixture, records: unknown): void {
  writeFileSync(f.journalPath, JSON.stringify(records, null, 2), 'utf8');
}

function cardCount(f: Fixture): number {
  return readdirSync(f.service.store.memoriesDirPath()).filter((name) => name.endsWith('.md')).length;
}

describe('deletion journal fail-closed behaviour', () => {
  test('corrupt_deletion_journal_is_not_treated_as_empty', () => {
    const f = fixture();
    writeFileSync(f.journalPath, '{"not": "an array"', 'utf8');

    assert.throws(() => readDeletionJournal(f.service.store), { name: 'JournalCorruptError' });
    assert.throws(
      () =>
        f.service.create({
          contentClass: 'distilled',
          kind: 'fact',
          title: 'blocked',
          sourceId: 'c',
          body: 'y',
        }),
      { name: 'JournalCorruptError' },
    );
    assert.equal(cardCount(f), 1, 'no card may be written while the journal is unreadable');
  });

  test('unreadable_deletion_journal_blocks_mutations', () => {
    const f = fixture();
    // A directory at the journal path cannot be read as a regular file.
    mkdirSync(f.journalPath);

    assert.throws(
      () =>
        f.service.create({
          contentClass: 'distilled',
          kind: 'fact',
          title: 'blocked',
          sourceId: 'c',
          body: 'y',
        }),
      { name: 'JournalCorruptError' },
    );
    assert.equal(cardCount(f), 1);
    assert.equal(existsSync(f.filePath), true);
  });

  test('a journal record with an invalid structure is rejected wholesale', () => {
    const f = fixture();
    writeJournal(f, [{ ...recordFor(f), quarantineName: '../../escape.md' }]);

    assert.throws(() => readDeletionJournal(f.service.store), { name: 'JournalCorruptError' });
  });

  test('crash_after_journal_before_rename_is_recovered_safely', () => {
    const f = fixture();
    writeJournal(f, [recordFor(f)]);

    const report = f.service.init();

    assert.deepEqual(report.cleared, [f.memoryId]);
    assert.deepEqual(report.needsAttention, []);
    assert.equal(existsSync(f.filePath), true, 'the card was never moved');
    assert.equal(readDeletionJournal(f.service.store).length, 0, 'stale record dropped');
  });

  test('mismatched_original_file_is_never_overwritten', () => {
    const f = fixture();
    const record = recordFor(f); // identity of the real card

    // Replace the card with a different file: same name, different inode.
    rmSync(f.filePath);
    writeFileSync(f.filePath, 'someone else wrote here', 'utf8');
    writeJournal(f, [record]);

    assert.throws(() => f.service.list(), { name: 'RecoveryIncompleteError' });
    assert.equal(readFileSync(f.filePath, 'utf8'), 'someone else wrote here');
    assert.equal(readDeletionJournal(f.service.store).length, 1, 'record kept for a human');
  });

  test('recovery_attention_is_reported_by_init', () => {
    const f = fixture();
    const record = recordFor(f);
    rmSync(f.filePath);
    writeFileSync(f.filePath, 'replacement', 'utf8');
    writeJournal(f, [record]);

    let caught: unknown;
    try {
      f.service.init();
    } catch (error) {
      caught = error;
    }

    assert.ok(caught instanceof Error);
    const details = (caught as { details?: string[] }).details;
    assert.ok(Array.isArray(details));
    assert.equal(details.length, 1);
    assert.match(details[0]!, new RegExp(f.memoryId));
  });

  test('ordinary_cli_operation_does_not_bypass_pending_recovery', () => {
    const f = fixture();
    const record = recordFor(f);
    rmSync(f.filePath);
    writeFileSync(f.filePath, 'replacement', 'utf8');
    writeJournal(f, [record]);

    assert.throws(
      () =>
        f.service.create({
          contentClass: 'distilled',
          kind: 'fact',
          title: 'must not be written',
          sourceId: 'c',
          body: 'y',
        }),
      { name: 'RecoveryIncompleteError' },
    );
    assert.equal(cardCount(f), 1, 'no new card while recovery is unresolved');
    assert.equal(readFileSync(f.filePath, 'utf8'), 'replacement');
  });
});

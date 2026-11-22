import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  renameSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, describe, test } from 'node:test';
import { MemoryService } from '../src/core/memory-service.ts';
import { testService } from '../support/service-fixture.ts';
import { fileIdentity } from '../src/core/fs-safe.ts';
import { rebuildIndex } from '../src/indexing/indexer.ts';
import { markIndexed, readDeletionJournal, stageDeletion } from '../src/storage/deletion.ts';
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
  root: string;
  service: MemoryService;
  memoryId: string;
  filePath: string;
  journalPath: string;
  quarantineDir: string;
}

function fixture(): Fixture {
  const root = tempDir();
  const service = testService({ root, agentId: 'agent_a' });
  const card = service.create({
    contentClass: 'distilled',
    kind: 'fact',
    title: 'recoverable',
    sourceId: 'c',
    body: 'x',
  });
  const quarantineDir = service.store.quarantineDirPath(true);
  assert.ok(quarantineDir);
  return {
    root,
    service,
    memoryId: card.meta.id,
    filePath: card.filePath,
    journalPath: join(service.store.agentDirPath(), 'deletion-journal.json'),
    quarantineDir,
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
  // Identities are persisted as decimal strings, exactly like the real journal.
  const serialised = (records as Array<Record<string, unknown>>).map((record) => ({
    ...record,
    dev: typeof record.dev === 'bigint' ? record.dev.toString(10) : record.dev,
    ino: typeof record.ino === 'bigint' ? record.ino.toString(10) : record.ino,
  }));
  writeFileSync(f.journalPath, JSON.stringify(serialised, null, 2), 'utf8');
}

/**
 * Replace the card at its path without freeing the original inode: park the old
 * file first, then write the replacement. Linux reuses freed inodes quickly, so
 * unlink+create does not reliably produce a different identity.
 */
function replaceOriginal(f: Fixture, content: string): void {
  const parked = `${f.filePath}.parked`;
  renameSync(f.filePath, parked);
  writeFileSync(f.filePath, content, 'utf8');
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

  test('duplicate transaction records are rejected wholesale', () => {
    const f = fixture();
    const record = recordFor(f);

    writeJournal(f, [record, { ...record }]);
    assert.throws(() => readDeletionJournal(f.service.store), { name: 'JournalCorruptError' });

    writeJournal(f, [record, { ...record, txid: 'del-zzz999-99aabbcc', quarantineName: `${f.memoryId}.del-zzz999-99aabbcc.md` }]);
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

    replaceOriginal(f, 'someone else wrote here');
    writeJournal(f, [record]);

    assert.throws(() => f.service.list(), { name: 'RecoveryIncompleteError' });
    assert.equal(readFileSync(f.filePath, 'utf8'), 'someone else wrote here');
    assert.equal(readDeletionJournal(f.service.store).length, 1, 'record kept for a human');
  });

  test('indexed_deletion_with_reappeared_original_blocks_recovery', () => {
    const f = fixture();
    const record = recordFor(f);

    // Simulate a committed deletion: card moved into quarantine, then someone
    // writes a file back at the original path.
    renameSync(f.filePath, join(f.quarantineDir, record.quarantineName));
    writeFileSync(f.filePath, 'resurrected', 'utf8');
    writeJournal(f, [{ ...record, phase: 'indexed' }]);

    const report = f.service.recoverDeletions();

    assert.equal(report.purged.length, 0, 'nothing may be purged');
    assert.equal(report.needsAttention.length, 1);
    assert.equal(existsSync(join(f.quarantineDir, record.quarantineName)), true);
    assert.equal(readDeletionJournal(f.service.store).length, 1);
    assert.throws(() => f.service.list(), { name: 'RecoveryIncompleteError' });
    assert.equal(readFileSync(f.filePath, 'utf8'), 'resurrected');
  });

  test('indexed_deletion_with_missing_quarantine_and_original_present_keeps_journal', () => {
    const f = fixture();
    const record = recordFor(f);

    // No quarantined copy at all, but the original path still has a file.
    writeJournal(f, [{ ...record, phase: 'indexed' }]);

    const report = f.service.recoverDeletions();

    assert.equal(report.cleared.length, 0, 'journal must not be cleared');
    assert.equal(report.needsAttention.length, 1);
    assert.equal(readDeletionJournal(f.service.store).length, 1);
    assert.equal(existsSync(f.filePath), true);
  });

  test('mark_indexed_requires_existing_transaction', () => {
    const f = fixture();
    const staged = stageDeletion(f.service.store, f.memoryId);

    assert.throws(
      () => markIndexed(f.service.store, 'del-missing-00000000', f.memoryId),
      { name: 'IntegrityError' },
    );
    assert.equal(existsSync(staged.quarantinePath), true, 'nothing may be purged');
    assert.equal(readDeletionJournal(f.service.store)[0]!.phase, 'staged');
  });

  test('mark_indexed_rejects_unexpected_phase', () => {
    const f = fixture();
    const staged = stageDeletion(f.service.store, f.memoryId);
    markIndexed(f.service.store, staged.record.txid, f.memoryId);

    assert.throws(
      () => markIndexed(f.service.store, staged.record.txid, f.memoryId),
      { name: 'IntegrityError' },
    );
    assert.equal(existsSync(staged.quarantinePath), true);
  });

  test('index_committed_without_journal_record_does_not_purge', () => {
    const f = fixture();
    const staged = stageDeletion(f.service.store, f.memoryId);
    rebuildIndex(f.service.store);

    // The journal disappears between staging and the mark: the caller must not
    // treat that as "already marked" and purge the quarantined card.
    rmSync(f.journalPath);
    assert.throws(
      () => markIndexed(f.service.store, staged.record.txid, f.memoryId),
      { name: 'IntegrityError' },
    );
    assert.equal(existsSync(staged.quarantinePath), true);
  });

  test('identity_above_safe_integer_round_trips_exactly', () => {
    const f = fixture();
    const big = 29273397578691620n;
    const odd = big + 1n; // odd values above 2^53 cannot survive a double round-trip
    writeJournal(f, [{ ...recordFor(f), dev: odd.toString(), ino: big.toString() }]);

    const [record] = readDeletionJournal(f.service.store);
    assert.ok(record);
    assert.equal(record.dev, odd);
    assert.equal(record.ino, big);
    assert.notEqual(BigInt(String(Number(odd))), odd, 'a JSON number would have rounded');
  });

  test('distinct_large_identities_are_not_merged', () => {
    const f = fixture();
    const base = 29273397578691620n;
    writeJournal(f, [{ ...recordFor(f), ino: (base + 1n).toString() }]);

    const [record] = readDeletionJournal(f.service.store);
    assert.ok(record);
    assert.notEqual(record.ino, base, 'a neighbouring id must not compare equal');
    assert.equal(record.ino, base + 1n);
  });

  test('legacy_numeric_identity_that_lost_precision_is_rejected', () => {
    const f = fixture();
    writeJournal(f, [{ ...recordFor(f), dev: 1, ino: Number.MAX_SAFE_INTEGER + 2 }]);

    assert.throws(() => readDeletionJournal(f.service.store), { name: 'JournalCorruptError' });
  });

  test('journal_identity_rejects_non_canonical_decimal', () => {
    const f = fixture();
    for (const bad of ['007', '+7', ' 7', '7 ', '0x10', '1e3', '', '  ']) {
      writeJournal(f, [{ ...recordFor(f), ino: bad }]);
      assert.throws(
        () => readDeletionJournal(f.service.store),
        { name: 'JournalCorruptError' },
        `expected rejection for ${JSON.stringify(bad)}`,
      );
    }
  });

  test('journal_identity_rejects_out_of_range', () => {
    const f = fixture();
    writeJournal(f, [{ ...recordFor(f), ino: '18446744073709551616' }]); // 2^64
    assert.throws(() => readDeletionJournal(f.service.store), { name: 'JournalCorruptError' });

    writeJournal(f, [{ ...recordFor(f), ino: '18446744073709551615' }]); // 2^64-1
    assert.equal(readDeletionJournal(f.service.store).length, 1);
  });

  test('recovery_attention_is_reported_by_init', () => {
    const f = fixture();
    const record = recordFor(f);
    replaceOriginal(f, 'replacement');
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

  test('ordinary_cli_operation_does_not_bypass_pending_recovery', (t) => {
    const f = fixture();
    const record = recordFor(f);
    replaceOriginal(f, 'replacement');
    writeJournal(f, [record]);

    const cli = join(process.cwd(), 'src', 'cli.ts');
    const result = spawnSync(process.execPath, [cli, 'list', '--root', f.root, '--agent', 'agent_a'], {
      encoding: 'utf8',
      env: { ...process.env, AGENT_MEMORY_ROOT: f.root },
    });

    if (result.error) return t.skip(`cannot spawn node here: ${result.error.message}`);

    assert.equal(result.status, 1, 'the CLI must fail, not print a partial list');
    assert.match(String(result.stderr), /RECOVERY_INCOMPLETE/);
    assert.match(String(result.stderr), new RegExp(f.memoryId));
  });
});

/**
 * Quarantine-based deletion with a minimal journal.
 *
 * Deleting a memory is three steps, not one:
 *
 *   1. stage   — move the card into `agents/<id>/quarantine/` and record what
 *                was moved (identity included) in `deletion-journal.json`;
 *   2. index   — rebuild and atomically replace `index.json`; only after this
 *                is the deletion logically complete;
 *   3. purge   — unlink the quarantined file and drop the journal record.
 *
 * If step 2 fails, the card is moved back (verified by device+inode). If that
 * restore cannot be proven safe, the file stays in quarantine and the journal
 * says so. If step 3 fails, the record stays as `indexed`: the card is already
 * gone from the index and must not come back as an active memory.
 *
 * None of this is atomic. Between "check" and "rename" the filesystem can still
 * change underneath us; every step re-verifies identity and reports rather than
 * guessing. The journal is what makes an interrupted process recoverable on the
 * next start.
 */

import { dirname, join } from 'node:path';
import {
  DurabilityLimitedError,
  IntegrityError,
  JournalCorruptError,
  PartialCommitError,
  RecoveryIncompleteError,
  SecurityError,
  UntrustedFileError,
} from '../core/errors.ts';
import { MEMORY_ID_RE } from '../core/access-policy.ts';
import {
  fileIdentity,
  lstatOrNull,
  readFileVerified,
  removeIfSameFile,
  renameWithRetry,
  syncDirectory,
  writeFileAtomic,
} from '../core/fs-safe.ts';
import type { FileIdentity } from '../core/fs-safe.ts';
import { nodeFsOps } from '../core/fsops.ts';
import type { FsOpsV1b } from '../core/fsops.ts';
import type { LocalMemoryStore } from './local-store.ts';

export interface DeletionRecord {
  txid: string;
  memoryId: string;
  /** File name only, inside the agent's memories directory. */
  originalName: string;
  /** File name only, inside the agent's quarantine directory. */
  quarantineName: string;
  /** Exact file identity; BigInt because Windows IDs exceed 2^53. */
  dev: bigint;
  ino: bigint;
  /** `staged` = not yet indexed; `indexed` = logically deleted, purge pending. */
  phase: 'staged' | 'indexed';
  stagedAt: string;
}

export interface RecoveryReport {
  restored: string[];
  purged: string[];
  /** Stale records cleared because the move provably never happened. */
  cleared: string[];
  needsAttention: string[];
}

const JOURNAL_NAME = 'deletion-journal.json';

function journalPath(store: LocalMemoryStore): string {
  return join(store.agentDirPath(), JOURNAL_NAME);
}

/**
 * Read a journal by explicit path.
 *
 * Backup needs this: resolving the path through `store.agentDirPath()` calls
 * `layout(true)` and would create a missing `memories/` directory during what is
 * supposed to be a read-only snapshot. The validation below is unchanged — this
 * is only the path source.
 */
export function readDeletionJournalFile(
  file: string,
  ops: FsOpsV1b = nodeFsOps,
): DeletionRecord[] {
  // Only a definitive ENOENT may be read as "no pending transactions". Any
  // other failure (EACCES, EIO, ENOTDIR) means the filesystem could not answer,
  // and guessing "empty" would erase the evidence of an interrupted deletion.
  let exists: unknown;
  try {
    exists = lstatOrNull(file, ops);
  } catch (error) {
    throw new JournalCorruptError(
      'the deletion journal path cannot be inspected safely; refusing to treat it as empty',
      [error instanceof Error ? error.message : String(error)],
    );
  }
  if (exists === null) return [];

  let text: string;
  try {
    text = readFileVerified(file, 'deletion journal', ops).toString('utf8');
  } catch (error) {
    throw new JournalCorruptError(
      'the deletion journal exists but cannot be read safely; refusing to treat it as empty',
      [error instanceof Error ? error.message : String(error)],
    );
  }

  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch (error) {
    throw new JournalCorruptError(
      'the deletion journal is not valid JSON; refusing to treat it as empty',
      [error instanceof Error ? error.message : String(error)],
    );
  }

  if (typeof raw === 'object' && raw !== null && !Array.isArray(raw)) {
    const shape = raw as { format?: unknown; format_version?: unknown; records?: unknown };
    if (shape.format === 'agentmemory-deletion-journal' && shape.format_version === 2) {
      if (Array.isArray(shape.records) && shape.records.length === 0) return [];
      throw new RecoveryIncompleteError(
        'a v2 deletion transaction is pending; automatic recovery is not implemented in 1b-3',
      );
    }
    throw new JournalCorruptError('the deletion journal is not a supported array or v2 envelope');
  }
  if (!Array.isArray(raw)) {
    throw new JournalCorruptError('the deletion journal is not an array');
  }

  const problems: string[] = [];
  const records: DeletionRecord[] = [];

  raw.forEach((entry, index) => {
    const record = validateRecord(entry, index, problems);
    if (record) records.push(record);
  });

  // Duplicate ids make the journal ambiguous: two records could claim the same
  // transaction or the same card, and "pick one" is exactly the guess this
  // module refuses to make.
  const seenTxid = new Set<string>();
  const seenMemory = new Set<string>();
  for (const record of records) {
    if (seenTxid.has(record.txid)) problems.push(`duplicate txid: ${record.txid}`);
    seenTxid.add(record.txid);
    if (seenMemory.has(record.memoryId)) problems.push(`duplicate memoryId: ${record.memoryId}`);
    seenMemory.add(record.memoryId);
  }

  if (problems.length > 0) {
    throw new JournalCorruptError(
      `the deletion journal has ${problems.length} invalid record(s); refusing to use unverified ` +
        'paths for rename or delete',
      problems,
    );
  }

  return records;
}

/** Convenience wrapper for recovery paths that already have a store. */
export function readDeletionJournal(store: LocalMemoryStore): DeletionRecord[] {
  return readDeletionJournalFile(journalPath(store), store.fsOps);
}

/** Device/inode numbers are unsigned 64-bit on every platform we support. */
const MAX_IDENTITY = 18446744073709551615n;

/**
 * Parse an identity field.
 *
 * Canonical form is a **decimal string without sign, exponent, whitespace or
 * leading zeros**, in the range `0 … 2^64-1` — exactly what
 * `BigInt.prototype.toString(10)` produces.
 *
 * A legacy numeric field is accepted only when it is a non-negative *safe*
 * integer — those convert to BigInt without loss. An unsafe legacy number has
 * already lost precision, so it is rejected instead of being "restored" by
 * stringifying a rounded double.
 */
function parseIdentity(
  value: unknown,
  prefix: string,
  field: 'dev' | 'ino',
  problems: string[],
): bigint | null {
  if (typeof value === 'string') {
    if (!/^(0|[1-9][0-9]*)$/.test(value)) {
      problems.push(
        `${prefix}: ${field} must be a canonical decimal string (digits only, no sign, ` +
          'no exponent, no leading zeros)',
      );
      return null;
    }
    const parsed = BigInt(value);
    if (parsed > MAX_IDENTITY) {
      problems.push(`${prefix}: ${field} is outside the unsigned 64-bit range`);
      return null;
    }
    return parsed;
  }

  if (typeof value === 'number') {
    if (!Number.isSafeInteger(value) || value < 0) {
      problems.push(
        `${prefix}: legacy numeric ${field}=${value} exceeds the safe integer range; ` +
          'its precision is already lost and cannot be recovered',
      );
      return null;
    }
    return BigInt(value);
  }

  problems.push(`${prefix}: ${field} is missing or not a string`);
  return null;
}

/**
 * Validate one record far enough that its file names can never escape the
 * agent's directories and its identity fields are usable.
 */
function validateRecord(
  entry: unknown,
  index: number,
  problems: string[],
): DeletionRecord | null {
  const prefix = `record[${index}]`;
  if (typeof entry !== 'object' || entry === null) {
    problems.push(`${prefix}: not an object`);
    return null;
  }

  const raw = entry as Record<string, unknown>;
  const before = problems.length;

  if (typeof raw.txid !== 'string' || !/^del-[a-z0-9]+-[0-9a-f]{8}$/.test(raw.txid)) {
    problems.push(`${prefix}: invalid txid`);
  }
  if (typeof raw.memoryId !== 'string' || !MEMORY_ID_RE.test(raw.memoryId)) {
    problems.push(`${prefix}: invalid memoryId`);
  }
  if (raw.phase !== 'staged' && raw.phase !== 'indexed') {
    problems.push(`${prefix}: invalid phase`);
  }
  if (typeof raw.stagedAt !== 'string' || Number.isNaN(Date.parse(raw.stagedAt))) {
    problems.push(`${prefix}: invalid stagedAt`);
  }

  const dev = parseIdentity(raw.dev, prefix, 'dev', problems);
  const ino = parseIdentity(raw.ino, prefix, 'ino', problems);

  if (problems.length !== before || dev === null || ino === null) return null;

  const memoryId = raw.memoryId as string;
  const txid = raw.txid as string;
  const expectedOriginal = `${memoryId}.md`;
  const expectedQuarantine = `${memoryId}.${txid}.md`;

  if (raw.originalName !== expectedOriginal) {
    problems.push(`${prefix}: originalName must be exactly "${expectedOriginal}"`);
  }
  if (raw.quarantineName !== expectedQuarantine) {
    problems.push(`${prefix}: quarantineName must be exactly "${expectedQuarantine}"`);
  }

  if (problems.length !== before) return null;

  return {
    txid,
    memoryId,
    originalName: expectedOriginal,
    quarantineName: expectedQuarantine,
    dev,
    ino,
    phase: raw.phase as 'staged' | 'indexed',
    stagedAt: raw.stagedAt as string,
  };
}

/** Journal on disk: identities are decimal strings, never JSON numbers. */
interface JournalRecordJson {
  txid: string;
  memoryId: string;
  originalName: string;
  quarantineName: string;
  dev: string;
  ino: string;
  phase: 'staged' | 'indexed';
  stagedAt: string;
}

function requireDirSync(store: LocalMemoryStore, dir: string): void {
  if (syncDirectory(store.fsOps, dir) !== 'dir_sync') {
    throw new DurabilityLimitedError(`directory sync is unsupported for ${dir}`);
  }
}

function writeDeletionJournal(store: LocalMemoryStore, records: DeletionRecord[]): void {
  if (records.length === 0) {
    const file = journalPath(store);
    if (lstatOrNull(file, store.fsOps) !== null) {
      store.fsOps.unlink(file);
      requireDirSync(store, store.agentDirPath());
    }
    return;
  }

  const serialised: JournalRecordJson[] = records.map((record) => ({
    txid: record.txid,
    memoryId: record.memoryId,
    originalName: record.originalName,
    quarantineName: record.quarantineName,
    dev: record.dev.toString(10),
    ino: record.ino.toString(10),
    phase: record.phase,
    stagedAt: record.stagedAt,
  }));

  writeFileAtomic(store.agentDirPath(), JOURNAL_NAME, `${JSON.stringify(serialised, null, 2)}\n`, store.fsOps);
  requireDirSync(store, store.agentDirPath());
}

export interface StagedDeletion {
  record: DeletionRecord;
  originalPath: string;
  quarantinePath: string;
}

/**
 * Move one card into quarantine and record it. The caller owns the follow-up
 * (index rebuild, restore on failure, purge on success).
 */
export function stageDeletion(store: LocalMemoryStore, memoryId: string): StagedDeletion {
  if (store.fsOps.durability().dirSync !== 'supported') {
    throw new DurabilityLimitedError('refusing to start a deletion without directory-sync durability');
  }
  const originalPath = store.memoryFilePathFor(memoryId);
  const identity = fileIdentity(originalPath, store.fsOps);
  if (identity === null) {
    throw new UntrustedFileError(`memory ${memoryId} disappeared before it could be staged`);
  }

  const quarantineDir = store.quarantineDirPath(true);
  if (quarantineDir === null) {
    throw new SecurityError('could not create the quarantine directory');
  }
  const now = store.fsOps.clock();
  const txid = store.fsOps.newTxid(now);
  const quarantineName = `${memoryId}.${txid}.md`;
  const quarantinePath = join(quarantineDir, quarantineName);

  if (lstatOrNull(quarantinePath, store.fsOps) !== null) {
    throw new SecurityError(`refusing to overwrite a quarantined file: ${quarantineName}`);
  }

  const record: DeletionRecord = {
    txid,
    memoryId,
    originalName: `${memoryId}.md`,
    quarantineName,
    dev: identity.dev,
    ino: identity.ino,
    phase: 'staged',
    stagedAt: now.toISOString(),
  };

  // Journal first: if the process dies right after the rename, the next start
  // sees "staged" plus a quarantined file and can restore it.
  writeDeletionJournal(store, [...readDeletionJournal(store), record]);

  try {
    renameWithRetry(originalPath, quarantinePath, 6, store.fsOps);
  } catch (error) {
    if (lstatOrNull(quarantinePath, store.fsOps) === null) {
      writeDeletionJournal(
        store,
        readDeletionJournal(store).filter((entry) => entry.txid !== txid),
      );
    }
    throw error;
  }

  // The rename has succeeded. From here on the journal must survive every
  // failure; recovery needs it to decide whether to restore Q or report a
  // pending transaction.
  try {
    requireDirSync(store, dirname(originalPath));
    requireDirSync(store, dirname(quarantinePath));
  } catch (error) {
    throw new RecoveryIncompleteError(
      'the card was quarantined but its directory entry could not be synced; the journal was preserved',
      [txid, error instanceof Error ? error.message : String(error)],
    );
  }

  // rename preserves the inode; if it does not, we moved the wrong file.
  const moved = fileIdentity(quarantinePath, store.fsOps);
  if (moved === null || moved.dev !== identity.dev || moved.ino !== identity.ino) {
    try {
      renameWithRetry(quarantinePath, originalPath, 6, store.fsOps);
      requireDirSync(store, dirname(quarantinePath));
      requireDirSync(store, dirname(originalPath));
    } catch {
      // leave the journal entry; recoverDeletions() will report it
    }
    throw new UntrustedFileError(
      `memory ${memoryId} changed while it was being moved to quarantine`,
    );
  }

  return { record, originalPath, quarantinePath };
}

/**
 * Mark the record as logically deleted (index committed).
 *
 * Requires exactly one record with this txid, owned by this memory, still in
 * `staged`. A missing, duplicated or already-advanced record means the journal
 * and the caller disagree — silently rewriting the journal would let a purge
 * proceed on evidence nobody verified.
 */
export function markIndexed(
  store: LocalMemoryStore,
  txid: string,
  memoryId: string,
): void {
  const records = readDeletionJournal(store);
  const matching = records.filter((entry) => entry.txid === txid);

  if (matching.length !== 1) {
    throw new IntegrityError(
      `cannot mark transaction ${txid} as indexed: found ${matching.length} matching record(s)`,
      matching.length === 0 ? ['no record with this txid'] : ['duplicate records with this txid'],
    );
  }

  const record = matching[0]!;
  if (record.memoryId !== memoryId) {
    throw new IntegrityError(
      `cannot mark transaction ${txid} as indexed: it belongs to ${record.memoryId}, not ${memoryId}`,
      [`expected ${memoryId}, found ${record.memoryId}`],
    );
  }
  if (record.phase !== 'staged') {
    throw new IntegrityError(
      `cannot mark transaction ${txid} as indexed: phase is already "${record.phase}"`,
      [`expected phase "staged", found "${record.phase}"`],
    );
  }

  writeDeletionJournal(
    store,
    records.map((entry) => (entry.txid === txid ? { ...entry, phase: 'indexed' as const } : entry)),
  );
}

/**
 * Try to move a staged card back. Returns true only when the original file was
 * restored and verified; otherwise the quarantine file and journal stay put.
 */
export function restoreStaged(store: LocalMemoryStore, staged: StagedDeletion): boolean {
  if (store.fsOps.durability().dirSync !== 'supported') {
    throw new DurabilityLimitedError('refusing to restore without directory-sync durability');
  }
  const { record, originalPath, quarantinePath } = staged;

  const movedIdentity = fileIdentity(quarantinePath, store.fsOps);
  if (
    movedIdentity === null ||
    movedIdentity.dev !== record.dev ||
    movedIdentity.ino !== record.ino
  ) {
    return false;
  }
  if (lstatOrNull(originalPath, store.fsOps) !== null) {
    // Someone put a file back at the original name during the rebuild; never
    // overwrite it. The staged copy stays quarantined and the journal reports it.
    return false;
  }

  try {
    renameWithRetry(quarantinePath, originalPath, 6, store.fsOps);
    requireDirSync(store, dirname(quarantinePath));
    requireDirSync(store, dirname(originalPath));
  } catch {
    return false;
  }

  const restored = fileIdentity(originalPath, store.fsOps);
  const ok = restored !== null && restored.dev === record.dev && restored.ino === record.ino;
  if (ok) {
    writeDeletionJournal(
      store,
      readDeletionJournal(store).filter((entry) => entry.txid !== record.txid),
    );
  }
  return ok;
}

/** Purge a quarantined file after a successful index commit. */
export function purgeStaged(store: LocalMemoryStore, staged: StagedDeletion): boolean {
  if (store.fsOps.durability().dirSync !== 'supported') {
    throw new DurabilityLimitedError('refusing to purge quarantine without directory-sync durability');
  }
  const { record, quarantinePath } = staged;
  const identity = fileIdentity(quarantinePath, store.fsOps);
  if (identity === null) {
    // Already gone: treat as purged and drop the record.
    writeDeletionJournal(
      store,
      readDeletionJournal(store).filter((entry) => entry.txid !== record.txid),
    );
    return true;
  }
  if (identity.dev !== record.dev || identity.ino !== record.ino) {
    // The quarantined file is not the one we staged; do not delete it.
    return false;
  }
  if (!removeIfSameFile(quarantinePath, { dev: record.dev, ino: record.ino }, store.fsOps)) {
    return false;
  }
  requireDirSync(store, dirname(quarantinePath));
  writeDeletionJournal(
    store,
    readDeletionJournal(store).filter((entry) => entry.txid !== record.txid),
  );
  return true;
}

/**
 * Startup recovery.
 *
 * `staged` entries are un-finished deletions (the index was never committed):
 * put the card back when that can be verified. `indexed` entries are logically
 * deleted already, so only the physical purge remains.
 *
 * Every branch is deliberately conservative: when the files on disk and the
 * journal disagree, nothing is moved or deleted, the record stays, and the
 * reason goes into `needsAttention`.
 */
export function recoverDeletions(store: LocalMemoryStore): RecoveryReport {
  const report: RecoveryReport = {
    restored: [],
    purged: [],
    cleared: [],
    needsAttention: [],
  };
  const records = readDeletionJournal(store);
  if (records.length === 0) return report;
  if (store.fsOps.durability().dirSync !== 'supported') {
    throw new DurabilityLimitedError(
      `cannot recover ${records.length} pending deletion(s): directory sync is unsupported; evidence left untouched`,
    );
  }

  const quarantineDir = store.quarantineDirPath(false);
  const remaining: DeletionRecord[] = [];

  for (const record of records) {
    // No quarantine directory simply means no quarantined file can exist; it is
    // not by itself a contradiction. The branches below judge from the files.
    const quarantinePath = quarantineDir === null ? null : join(quarantineDir, record.quarantineName);
    const originalPath = store.memoryFilePathFor(record.memoryId);
    const quarantineExists = quarantinePath !== null && lstatOrNull(quarantinePath, store.fsOps) !== null;
    const originalExists = lstatOrNull(originalPath, store.fsOps) !== null;

    if (record.phase === 'staged') {
      if (originalExists && quarantineExists) {
        report.needsAttention.push(
          `${record.memoryId}: both the original path and a quarantined copy exist; nothing was changed`,
        );
        remaining.push(record);
        continue;
      }

      if (!quarantineExists) {
        if (!originalExists) {
          report.needsAttention.push(
            `${record.memoryId}: neither the original nor the quarantined file exists; evidence lost`,
          );
          remaining.push(record);
          continue;
        }
        // The move provably never happened only if the file at the original
        // path is still the file the journal described.
        const current = fileIdentity(originalPath, store.fsOps);
        if (current && current.dev === record.dev && current.ino === record.ino) {
          report.cleared.push(record.memoryId);
          continue; // drop the stale record, file untouched
        }
        report.needsAttention.push(
          `${record.memoryId}: original file does not match the journal identity; left untouched`,
        );
        remaining.push(record);
        continue;
      }

      // Quarantined copy exists, original path is free: restore.
      const restored = restoreStaged(store, {
        record,
        originalPath,
        quarantinePath: quarantinePath as string,
      });
      if (restored) report.restored.push(record.memoryId);
      else {
        report.needsAttention.push(`${record.memoryId}: could not restore safely`);
        remaining.push(record);
      }
      continue;
    }

    // phase === 'indexed'
    // A committed deletion must never have a file at the original path. If one
    // reappeared, the evidence contradicts the journal: keep everything and let
    // a human decide — do not purge the quarantined copy and do not drop the
    // record, because a rebuild would then index the resurrected card.
    if (originalExists) {
      report.needsAttention.push(
        `${record.memoryId}: deletion was recorded as committed, but a file exists at the ` +
          'original path; quarantined copy and journal kept',
      );
      remaining.push(record);
      continue;
    }

    if (!quarantineExists) {
      // Both paths clear: the purge already happened; the record is stale.
      report.cleared.push(record.memoryId);
      continue;
    }
    const purged = purgeStaged(store, {
      record,
      originalPath,
      quarantinePath: quarantinePath as string,
    });
    if (purged) report.purged.push(record.memoryId);
    else {
      report.needsAttention.push(`${record.memoryId}: quarantined file kept for manual cleanup`);
      remaining.push(record);
    }
  }

  writeDeletionJournal(store, remaining);
  return report;
}

/** Report used when a deletion could not be finished. */
export function partialDeletion(memoryId: string, txid: string, reason: string): PartialCommitError {
  return new PartialCommitError(
    `deletion of ${memoryId} is incomplete (txid ${txid}): ${reason}; ` +
      'the card stays in quarantine and its journal record remains until recovery runs',
    memoryId,
  );
}

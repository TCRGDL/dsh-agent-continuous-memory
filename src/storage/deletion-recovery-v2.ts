/**
 * Stage 1b-4: read-only W1–W6 classifier and deterministic executor.
 *
 * Classification uses only on-disk evidence. The executor never reclassifies;
 * it applies exactly the action named by the plan and leaves blocked scenes
 * byte-for-byte untouched.
 */

import { dirname, join } from 'node:path';
import {
  DurabilityLimitedError,
  IntegrityError,
  RecoveryIncompleteError,
} from '../core/errors.ts';
import {
  fileIdentity,
  lstatOrNull,
  readFileVerified,
  removeIfSameFile,
  renameWithRetry,
  syncDirectory,
} from '../core/fs-safe.ts';
import { sha256 } from '../core/hash.ts';
import type { FsOpsV1b } from '../core/fsops.ts';
import type { LocalMemoryStore } from './local-store.ts';
import {
  deletionJournalPath,
  deletionMarkerPath,
} from './deletion-v2.ts';
import {
  readJournalFileAny,
  writeJournalV2,
} from './deletion-journal-v2.ts';
import type { JournalV2Record } from './deletion-journal-v2.ts';
import {
  readDeletionMarker,
  writeDeletionMarker,
} from './deletion-marker.ts';
import { readTombstoneSource, parseTombstoneLedger } from './tombstone-ledger.ts';
import type { TombstoneRecord } from './tombstone-ledger.ts';
import { appendTombstone } from './tombstone-writer.ts';
import { highWaterFromLedger, readIndexState } from '../indexing/index-v2.ts';

export type RecoveryClass =
  | 'none'
  | 'W1'
  | 'W2'
  | 'W2bis'
  | 'W3'
  | 'W3b'
  | 'W4'
  | 'W5'
  | 'cleanup'
  | 'W6';

export type RecoveryAction = 'none' | 'abort' | 'restore' | 'continue' | 'cleanup' | 'blocked';

export interface RecoveryPlan {
  classification: RecoveryClass;
  action: RecoveryAction;
  txid: string | null;
  memoryId: string | null;
  phase: string | null;
  reasons: string[];
}

export interface RecoveryV2Report {
  plans: RecoveryPlan[];
  restored: string[];
  purged: string[];
  completed: string[];
  cleared: string[];
  needsAttention: string[];
}

interface Evidence {
  record: JournalV2Record;
  journal: ReturnType<typeof readJournalFileAny>;
  marker: ReturnType<typeof readDeletionMarker>;
  o: { bytes: Buffer; sha256: string; dev: bigint; ino: bigint } | null;
  q: { bytes: Buffer; sha256: string; dev: bigint; ino: bigint } | null;
  t: { record: TombstoneRecord; raw: Buffer } | null;
  index: ReturnType<typeof readIndexState> | { kind: 'invalid'; why: string };
  historical: { seq: number; lastTxid: string | null };
  problems: string[];
  markerPath: string;
  journalPath: string;
  qPath: string;
}

function readEvidence(store: LocalMemoryStore, memoryId: string): Evidence | null {
  const journalPath = deletionJournalPath(store);
  const markerPath = deletionMarkerPath(store);
  let journal;
  try {
    journal = readJournalFileAny(journalPath, store.agentId, store.fsOps);
  } catch (error) {
    return {
      record: null as never,
      journal: null,
      marker: null,
      o: null,
      q: null,
      t: null,
      index: { kind: 'invalid', why: 'journal unreadable' },
      historical: { seq: 0, lastTxid: null },
      problems: [`journal unreadable: ${error instanceof Error ? error.message : String(error)}`],
      markerPath,
      journalPath,
      qPath: '',
    };
  }
  if (journal === null) {
    const marker = readDeletionMarker(markerPath, store.agentId, store.fsOps);
    if (marker !== null) {
      return {
        record: null as never,
        journal: null,
        marker,
        o: null,
        q: null,
        t: null,
        index: { kind: 'missing' },
        historical: { seq: 0, lastTxid: null },
        problems: ['active marker exists without a journal'],
        markerPath,
        journalPath,
        qPath: '',
      };
    }
    return null;
  }
  if (journal.kind !== 'v2' || journal.value.records.length !== 1) {
    return {
      record: null as never,
      journal,
      marker: null,
      o: null,
      q: null,
      t: null,
      index: { kind: 'missing' },
      historical: { seq: 0, lastTxid: null },
      problems: ['journal is not exactly one v2 transaction'],
      markerPath,
      journalPath,
      qPath: '',
    };
  }
  const record = journal.value.records[0]!;
  const problems: string[] = [];
  let marker = null;
  try {
    marker = readDeletionMarker(markerPath, store.agentId, store.fsOps);
  } catch (error) {
    problems.push(`marker unreadable: ${error instanceof Error ? error.message : String(error)}`);
  }
  if (marker !== null) {
    if (marker.txid !== record.txid || marker.agent_id !== record.agent_id) {
      problems.push('marker txid/agent does not match journal');
    }
    if (marker.nonce !== record.marker_nonce) problems.push('marker nonce does not match journal');
    const rank = ['prepared', 'quarantined', 'index_committed', 'cleanup_pending'];
    if (rank.indexOf(marker.phase) > rank.indexOf(record.phase)) {
      problems.push('marker phase is ahead of journal');
    }
  }

  const ledger = readTombstoneSource(store.root, store.fsOps);
  const tEntry = ledger.ledger.lines.find((line) => line.record.txid === record.txid);
  let t: Evidence['t'] = null;
  if (tEntry !== undefined) t = { record: tEntry.record, raw: tEntry.raw };
  if (ledger.ledger.lines.some((line) => line.record.agent_id === store.agentId && line.record.memory_id === memoryId && line.record.txid !== record.txid)) {
    problems.push('another Tombstone exists for this memory');
  }

  const originalPath = store.memoryFilePathFor(memoryId);
  const qDir = store.quarantineDirPath(false);
  const qPath = qDir === null ? '' : join(qDir, record.quarantine_name);
  const readFile = (path: string): Evidence['o'] => {
    if (lstatOrNull(path, store.fsOps) === null) return null;
    const bytes = readFileVerified(path, 'recovery evidence', store.fsOps);
    const id = fileIdentity(path, store.fsOps);
    if (id === null) throw new IntegrityError('evidence file disappeared while reading');
    return { bytes, sha256: sha256(bytes), dev: id.dev, ino: id.ino };
  };
  let o: Evidence['o'] = null;
  let q: Evidence['q'] = null;
  try {
    o = readFile(originalPath);
    q = qPath === '' ? null : readFile(qPath);
  } catch (error) {
    problems.push(`O/Q unreadable: ${error instanceof Error ? error.message : String(error)}`);
  }
  if (o !== null) {
    if (o.dev.toString(10) !== record.dev || o.ino.toString(10) !== record.ino) {
      problems.push('O identity does not match journal');
    }
    if (o.sha256 !== record.source_sha256 || o.bytes.length !== record.source_bytes) {
      problems.push('O bytes do not match journal');
    }
  }
  if (q !== null) {
    if (q.dev.toString(10) !== record.dev || q.ino.toString(10) !== record.ino) {
      problems.push('Q identity does not match journal');
    }
    if (q.sha256 !== record.source_sha256 || q.bytes.length !== record.source_bytes) {
      problems.push('Q bytes do not match journal');
    }
  }

  let index: Evidence['index'];
  try {
    index = readIndexState(store);
  } catch (error) {
    index = {
      kind: 'invalid',
      why: error instanceof Error ? error.message : String(error),
    };
  }
  const historical = highWaterFromLedger(ledger.ledger, store.agentId);
  return {
    record,
    journal,
    marker,
    o,
    q,
    t,
    index,
    historical,
    problems,
    markerPath,
    journalPath,
    qPath,
  };
}

function indexHistorical(index: Evidence['index'], record: JournalV2Record): string | null {
  if (index.kind === 'invalid') return `index invalid: ${index.why}`;
  if (index.kind === 'missing') return null;
  if (index.kind === 'v1') return 'index is v1, not valid v2 commit evidence';
  if (index.value.agentId !== record.agent_id) return 'index agent mismatch';
  return null;
}

function indexContainsCurrent(index: Evidence['index'], record: JournalV2Record): boolean {
  return (
    index.kind === 'v2' &&
    record.deletion_commit_seq !== null &&
    index.value.deletion_commit_seq === record.deletion_commit_seq &&
    index.value.last_committed_transaction_id === record.txid
  );
}

function indexHistoricalMatches(index: Evidence['index'], historical: { seq: number; lastTxid: string | null }): boolean {
  return (
    index.kind === 'v2' &&
    index.value.deletion_commit_seq === historical.seq &&
    index.value.last_committed_transaction_id === historical.lastTxid
  );
}

function tombstoneMatches(evidence: Evidence): boolean {
  const { record, t } = evidence;
  if (t === null) return false;
  const r = t.record;
  return (
    r.agent_id === record.agent_id &&
    r.memory_id === record.memory_id &&
    r.txid === record.txid &&
    r.deletion_commit_seq === record.deletion_commit_seq &&
    r.source_sha256 === record.source_sha256 &&
    r.source_bytes === record.source_bytes &&
    r.source_persona_id === record.source_persona_id &&
    (record.tombstone_sha256 === null || record.tombstone_sha256 === sha256(t.raw))
  );
}

/** Read-only classification. Never writes to the memory root. */
export function classifyDeletionV2(store: LocalMemoryStore, memoryId: string): RecoveryPlan {
  const evidence = readEvidence(store, memoryId);
  if (evidence === null) {
    return { classification: 'none', action: 'none', txid: null, memoryId: null, phase: null, reasons: [] };
  }
  if (evidence.record === null) {
    return {
      classification: 'W6',
      action: 'blocked',
      txid: null,
      memoryId,
      phase: null,
      reasons: evidence.problems,
    };
  }
  const record = evidence.record;
  const reasons = [...evidence.problems];
  const make = (classification: RecoveryClass, action: RecoveryAction): RecoveryPlan => ({
    classification,
    action,
    txid: record.txid,
    memoryId,
    phase: record.phase,
    reasons,
  });
  if (reasons.length > 0) return make('W6', 'blocked');

  if (evidence.marker === null && lstatOrNull(evidence.markerPath, store.fsOps) !== null) {
    reasons.push('marker exists but cannot be parsed');
    return make('W6', 'blocked');
  }

  const hasT = evidence.t !== null;
  const o = evidence.o !== null;
  const q = evidence.q !== null;

  if (record.phase === 'prepared') {
    if (o && !q && !hasT) {
      const badIndex = indexHistorical(evidence.index, record);
      if (badIndex !== null && evidence.index.kind !== 'missing') {
        reasons.push(badIndex);
        return make('W6', 'blocked');
      }
      if (evidence.index.kind === 'v2' && !indexHistoricalMatches(evidence.index, evidence.historical)) {
        reasons.push('index high-water does not match historical ledger');
        return make('W6', 'blocked');
      }
      return make('W1', 'abort');
    }
    if (!o && q && !hasT) {
      const badIndex = indexHistorical(evidence.index, record);
      if (badIndex !== null || !indexHistoricalMatches(evidence.index, evidence.historical)) {
        reasons.push(badIndex ?? 'index does not prove historical high-water');
        return make('W2bis', 'blocked');
      }
      return make('W2', 'restore');
    }
    reasons.push('prepared transaction has incompatible O/Q/T evidence');
    return make('W6', 'blocked');
  }

  if (record.phase === 'quarantined') {
    if (!o && q && !hasT) {
      if (
        evidence.index.kind === 'v2' &&
        evidence.index.value.deletion_commit_seq === evidence.historical.seq + 1 &&
        evidence.index.value.last_committed_transaction_id === record.txid
      ) {
        return make('W3', 'continue');
      }
      if (indexHistoricalMatches(evidence.index, evidence.historical)) return make('W2', 'restore');
      reasons.push('index cannot prove pre-commit high-water');
      return make('W2bis', 'blocked');
    }
    // R2: restore completed, then the process died before M/J cleanup.
    if (o && !q && !hasT && indexHistoricalMatches(evidence.index, evidence.historical)) {
      return make('W2', 'abort');
    }
    reasons.push('quarantined transaction has incompatible O/Q/T evidence');
    return make('W6', 'blocked');
  }

  if (record.phase === 'index_committed') {
    if (!o && q && !hasT) {
      if (indexContainsCurrent(evidence.index, record)) {
        return make(record.tombstone_at === null ? 'W3' : 'W3b', 'continue');
      }
      reasons.push('index does not contain this transaction');
      return make('W6', 'blocked');
    }
    if (!o && q && hasT) {
      if (!tombstoneMatches(evidence)) {
        reasons.push('Tombstone fields do not match journal');
        return make('W6', 'blocked');
      }
      if (record.tombstone_at === null || evidence.t?.record.deleted_at !== record.tombstone_at) {
        reasons.push('J.tombstone_at missing or differs from Tombstone');
        return make('W6', 'blocked');
      }
      if (!indexContainsCurrent(evidence.index, record)) {
        reasons.push('index does not contain this transaction');
        return make('W6', 'blocked');
      }
      return make('W4', 'continue');
    }
    reasons.push('index_committed transaction has incompatible O/Q/T evidence');
    return make('W6', 'blocked');
  }

  if (record.phase === 'cleanup_pending') {
    if (!tombstoneMatches(evidence)) {
      reasons.push('Tombstone missing or does not match journal');
      return make('W6', 'blocked');
    }
    if (record.tombstone_at === null || evidence.t?.record.deleted_at !== record.tombstone_at) {
      reasons.push('J.tombstone_at missing or differs from Tombstone');
      return make('W6', 'blocked');
    }
    if (record.tombstone_sha256 === null || record.tombstone_sha256 !== sha256(evidence.t!.raw)) {
      reasons.push('J.tombstone_sha256 missing or does not match the Tombstone raw line');
      return make('W6', 'blocked');
    }
    if (!indexContainsCurrent(evidence.index, record)) {
      reasons.push('index does not contain this transaction');
      return make('W6', 'blocked');
    }
    if (!o && q) return make('cleanup', 'cleanup');
    if (!o && !q) return make('W5', 'cleanup');
    reasons.push('cleanup_pending has original card present');
    return make('W6', 'blocked');
  }

  reasons.push(`unknown phase: ${String(record.phase)}`);
  return make('W6', 'blocked');
}

function unlinkIfPresent(store: LocalMemoryStore, path: string): void {
  if (lstatOrNull(path, store.fsOps) === null) return;
  store.fsOps.unlink(path);
  syncDirectory(store.fsOps, dirname(path));
}

function removeMarkerThenJournal(store: LocalMemoryStore, evidence: Evidence): void {
  unlinkIfPresent(store, evidence.markerPath);
  unlinkIfPresent(store, evidence.journalPath);
}

function verifyQuarantine(evidence: Evidence, store: LocalMemoryStore): void {
  if (evidence.q === null) throw new IntegrityError('quarantine evidence disappeared');
  const id = fileIdentity(evidence.qPath, store.fsOps);
  if (id === null || id.dev !== evidence.q.dev || id.ino !== evidence.q.ino) {
    throw new IntegrityError('quarantine identity changed before recovery');
  }
}

function writeMarkerFor(store: LocalMemoryStore, evidence: Evidence, phase: JournalV2Record['phase']): void {
  writeDeletionMarker(store, evidence.markerPath, {
    format: 'agentmemory-deletion-active',
    format_version: 1,
    agent_id: evidence.record.agent_id,
    txid: evidence.record.txid,
    phase,
    nonce: evidence.record.marker_nonce,
    updated_at: store.fsOps.clock().toISOString(),
  });
}

function writeJournalPhase(
  store: LocalMemoryStore,
  evidence: Evidence,
  patch: Partial<JournalV2Record>,
): JournalV2Record {
  const next: JournalV2Record = { ...evidence.record, ...patch };
  writeJournalV2(store, {
    format: 'agentmemory-deletion-journal',
    format_version: 2,
    agent_id: next.agent_id,
    records: [next],
  }, evidence.journalPath);
  evidence.record = next;
  return next;
}

function purge(store: LocalMemoryStore, evidence: Evidence): void {
  if (evidence.q === null) return;
  verifyQuarantine(evidence, store);
  if (!removeIfSameFile(evidence.qPath, { dev: evidence.q.dev, ino: evidence.q.ino }, store.fsOps)) {
    throw new IntegrityError('quarantine changed before purge');
  }
  syncDirectory(store.fsOps, dirname(evidence.qPath));
}

/**
 * Execute exactly the action selected by the classifier. Re-reads and
 * reclassifies after each durable step only to make retries idempotent; it never
 * chooses a broader action than the original plan.
 */
export function executeDeletionRecovery(
  store: LocalMemoryStore,
  memoryId: string,
): RecoveryV2Report {
  const report: RecoveryV2Report = {
    plans: [],
    restored: [],
    purged: [],
    completed: [],
    cleared: [],
    needsAttention: [],
  };
  let plan = classifyDeletionV2(store, memoryId);
  report.plans.push(plan);
  if (plan.classification === 'none') return report;
  if (plan.action === 'blocked') {
    report.needsAttention.push(`${plan.classification}: ${plan.reasons.join('; ')}`);
    return report;
  }

  if (plan.action === 'abort') {
    const evidence = readEvidence(store, memoryId);
    if (evidence === null || evidence.record === null) throw new RecoveryIncompleteError('evidence disappeared');
    removeMarkerThenJournal(store, evidence);
    report.cleared.push(plan.txid ?? '');
    return report;
  }

  if (plan.action === 'restore') {
    let evidence = readEvidence(store, memoryId);
    if (evidence === null || evidence.record === null || evidence.q === null) {
      throw new RecoveryIncompleteError('restore evidence disappeared');
    }
    const originalPath = store.memoryFilePathFor(memoryId);
    if (lstatOrNull(originalPath, store.fsOps) !== null) {
      plan = classifyDeletionV2(store, memoryId);
      report.plans.push(plan);
      if (plan.classification === 'W1' || plan.classification === 'W2' || plan.classification === 'W3') {
        // Another process restored it; abort cleanup is safe below.
      } else {
        report.needsAttention.push('restore target is occupied');
        return report;
      }
    } else {
      verifyQuarantine(evidence, store);
      renameWithRetry(evidence.qPath, originalPath, 6, store.fsOps);
      syncDirectory(store.fsOps, dirname(evidence.qPath));
      syncDirectory(store.fsOps, dirname(originalPath));
      const restored = readFileVerified(originalPath, 'restored card', store.fsOps);
      if (sha256(restored) !== evidence.record.source_sha256) {
        throw new IntegrityError('restored bytes do not match journal');
      }
      store.fsOps.checkpoint('deletion:original-restored');
      evidence = readEvidence(store, memoryId);
      if (evidence === null) throw new RecoveryIncompleteError('evidence disappeared after restore');
    }
    removeMarkerThenJournal(store, evidence);
    report.restored.push(memoryId);
    return report;
  }

  // continue / cleanup: W3, W3b, W4, cleanup, W5
  let evidence = readEvidence(store, memoryId);
  if (evidence === null || evidence.record === null) throw new RecoveryIncompleteError('recovery evidence disappeared');
  if (plan.classification === 'W3' || plan.classification === 'W3b') {
    if (evidence.record.deletion_commit_seq === null) {
      if (
        evidence.index.kind !== 'v2' ||
        evidence.index.value.last_committed_transaction_id !== evidence.record.txid
      ) {
        throw new IntegrityError('W3 index does not contain the transaction sequence');
      }
      writeJournalPhase(store, evidence, {
        phase: 'index_committed',
        deletion_commit_seq: evidence.index.value.deletion_commit_seq,
        index_committed_at: store.fsOps.clock().toISOString(),
      });
      store.fsOps.checkpoint('deletion:journal-index-committed');
    }
    if (evidence.record.tombstone_at === null) {
      const fixed = store.fsOps.clock().toISOString();
      writeJournalPhase(store, evidence, { tombstone_at: fixed });
      store.fsOps.checkpoint('deletion:tombstone-time-fixed');
    }
    const record = evidence.record;
    if (record.tombstone_at === null || record.deletion_commit_seq === null) {
      throw new IntegrityError('cannot append Tombstone without fixed time/seq');
    }
    const t: TombstoneRecord = {
      format: 'agentmemory-tombstone',
      format_version: 1,
      agent_id: record.agent_id,
      memory_id: record.memory_id,
      txid: record.txid,
      deletion_commit_seq: record.deletion_commit_seq,
      deleted_at: record.tombstone_at,
      source_sha256: record.source_sha256,
      source_bytes: record.source_bytes,
      source_persona_id: record.source_persona_id,
    };
    const appended = appendTombstone(store, store.root, t);
    if (appended.durability === 'file_fsync_only') {
      writeJournalPhase(store, evidence, {
        tombstone_sha256: appended.lineSha256,
        durability: 'file_fsync_only',
      });
      throw new DurabilityLimitedError('Tombstone is file-fsync-only; recovery stopped');
    }
    evidence = readEvidence(store, memoryId);
    if (evidence === null || evidence.record === null) throw new RecoveryIncompleteError('evidence disappeared after append');
    writeJournalPhase(store, evidence, {
      phase: 'cleanup_pending',
      tombstone_sha256: appended.lineSha256,
      durability: 'dir_sync',
    });
    writeMarkerFor(store, evidence, 'cleanup_pending');
    store.fsOps.checkpoint('deletion:journal-cleanup-pending');
    store.fsOps.checkpoint('deletion:marker-cleanup-pending');
  } else if (plan.classification === 'W4') {
    if (evidence === null || evidence.record === null || evidence.record.tombstone_at === null || evidence.t === null) {
      throw new IntegrityError('W4 lacks fixed Tombstone time');
    }
    if (evidence.record.durability === 'file_fsync_only') {
      const txid = evidence.record.txid;
      const tRaw = evidence.t.raw;
      if (store.fsOps.durability().dirSync !== 'supported') {
        throw new DurabilityLimitedError(
          'Tombstone is file-fsync-only and this platform cannot prove root directory sync',
        );
      }
      const synced = syncDirectory(store.fsOps, store.root);
      if (synced !== 'dir_sync') {
        throw new DurabilityLimitedError('root directory sync was not achieved for Tombstone');
      }
      const reread = readTombstoneSource(store.root, store.fsOps);
      const line = reread.ledger.lines.find((entry) => entry.record.txid === txid);
      if (line === undefined || !line.raw.equals(tRaw)) {
        throw new IntegrityError('Tombstone changed while proving directory durability');
      }
    }
    writeJournalPhase(store, evidence, {
      phase: 'cleanup_pending',
      tombstone_sha256: sha256(evidence.t.raw),
      durability: 'dir_sync',
    });
    writeMarkerFor(store, evidence, 'cleanup_pending');
  }

  evidence = readEvidence(store, memoryId);
  if (evidence === null || evidence.record === null) throw new RecoveryIncompleteError('recovery evidence disappeared');
  if (evidence.q !== null) {
    purge(store, evidence);
    report.purged.push(memoryId);
  }
  removeMarkerThenJournal(store, evidence);
  report.completed.push(memoryId);
  return report;
}

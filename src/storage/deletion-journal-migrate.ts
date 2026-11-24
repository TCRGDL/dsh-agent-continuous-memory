/**
 * Controlled v1 -> v2 Journal migration.
 *
 * Only a single legacy `staged` record can be classified from O/Q identity
 * evidence. `indexed` is never inferred as committed. Migration only converts
 * evidence; it never restores, purges or appends a Tombstone.
 */

import { join } from 'node:path';
import {
  IntegrityError,
  JournalCorruptError,
  LegacyIndexedUnprovableError,
  RecoveryIncompleteError,
} from '../core/errors.ts';
import { lstatOrNull, readFileVerified } from '../core/fs-safe.ts';
import { sha256 } from '../core/hash.ts';
import { personaIdOf } from '../core/meta.ts';
import { isCanonicalUtc } from '../backup/json.ts';
import type { LocalMemoryStore } from './local-store.ts';
import { readDeletionJournalFile } from './deletion.ts';
import {
  deletionJournalPath,
  deletionMarkerPath,
} from './deletion-v2.ts';
import {
  readJournalFileAny,
  writeJournalV2,
} from './deletion-journal-v2.ts';
import type { JournalV2, JournalV2Record } from './deletion-journal-v2.ts';
import { readDeletionMarker, writeDeletionMarker } from './deletion-marker.ts';
import { readTombstoneSource } from './tombstone-ledger.ts';
import { highWaterFromLedger } from '../indexing/index-v2.ts';
import { readIndexState } from '../indexing/index-v2.ts';
import { rebuildIndexV2 } from '../indexing/indexer.ts';
import { parseStoredCard } from './frontmatter.ts';

export type MigrationResult = 'none' | 'empty' | 'staged';

function parseLegacyId(raw: string): bigint {
  if (!/^(0|[1-9][0-9]*)$/.test(raw)) throw new IntegrityError('legacy dev/ino is not canonical');
  return BigInt(raw);
}

export function migrateJournalV1(store: LocalMemoryStore): MigrationResult {
  const path = deletionJournalPath(store);
  const markerPath = deletionMarkerPath(store);
  let text: string;
  try {
    text = readFileVerified(path, 'legacy deletion journal', store.fsOps).toString('utf8');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return 'none';
    throw error;
  }
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch {
    throw new JournalCorruptError('legacy deletion journal is not valid JSON');
  }
  if (!Array.isArray(raw)) {
    const shape = readJournalFileAny(path, store.agentId, store.fsOps);
    if (shape === null || shape.kind !== 'v2') {
      throw new JournalCorruptError('deletion journal is neither v1 array nor v2 envelope');
    }
    return 'none';
  }
  if (raw.length === 0) {
    const empty: JournalV2 = {
      format: 'agentmemory-deletion-journal',
      format_version: 2,
      agent_id: store.agentId,
      records: [],
    };
    writeJournalV2(store, empty, path);
    return 'empty';
  }
  const records = readDeletionJournalFile(path, store.fsOps);
  if (records.length !== 1) {
    throw new RecoveryIncompleteError(
      'legacy journal has multiple pending records; refusing to choose one',
    );
  }
  const legacy = records[0]!;
  if (legacy.phase === 'indexed') {
    throw new LegacyIndexedUnprovableError(
      `legacy indexed transaction ${legacy.txid} cannot be proven committed; manual audit required`,
    );
  }
  // A v1 journal has no marker_nonce. An existing marker therefore cannot be
  // proven to belong to this transaction; never overwrite it during migration.
  if (lstatOrNull(markerPath, store.fsOps) !== null) {
    throw new RecoveryIncompleteError(
      'an active marker already exists; legacy v1 journal cannot prove marker ownership',
    );
  }

  const originalPath = store.memoryFilePathFor(legacy.memoryId);
  const quarantineDir = store.quarantineDirPath(false);
  const quarantinePath = quarantineDir === null ? null : join(quarantineDir, legacy.quarantineName);
  const originalExists = lstatOrNull(originalPath, store.fsOps) !== null;
  const quarantineExists =
    quarantinePath !== null && lstatOrNull(quarantinePath, store.fsOps) !== null;
  if (originalExists === quarantineExists) {
    throw new RecoveryIncompleteError(
      `legacy transaction ${legacy.txid} has O/Q existence ${originalExists}/${quarantineExists}; cannot classify`,
    );
  }
  const sourcePath = originalExists ? originalPath : quarantinePath!;
  const identity = lstatOrNull(sourcePath, store.fsOps);
  if (identity === null || !identity.isFile() || identity.nlink > 1n) {
    throw new IntegrityError('legacy transaction source is not a trusted file');
  }
  if (identity.dev !== legacy.dev || identity.ino !== legacy.ino) {
    throw new IntegrityError('legacy transaction dev/ino does not match the file on disk');
  }
  const bytes = readFileVerified(sourcePath, 'legacy migration source', store.fsOps);
  const parsed = parseStoredCard(bytes.toString('utf8'), sourcePath);
  if (parsed.meta.id !== legacy.memoryId || parsed.meta.agentId !== store.agentId) {
    throw new IntegrityError('legacy migration source card metadata does not match the journal');
  }
  if (!isCanonicalUtc(legacy.stagedAt)) {
    throw new IntegrityError('legacy stagedAt is not canonical UTC; refusing to guess a timestamp');
  }

  const ledger = readTombstoneSource(store.root, store.fsOps);
  const highWater = highWaterFromLedger(ledger.ledger, store.agentId);
  const state = readIndexState(store);
  let index;
  if (state.kind === 'v2') {
    index = state.value;
    if (
      index.deletion_commit_seq !== highWater.seq ||
      index.last_committed_transaction_id !== highWater.lastTxid
    ) {
      throw new IntegrityError('existing index v2 high-water conflicts with the Tombstone ledger');
    }
    if (index.agentId !== store.agentId) throw new IntegrityError('index agent mismatch');
  } else if (state.kind === 'v1') {
    // v1 index has no txid commit evidence; rebuild from real cards + ledger.
    index = rebuildIndexV2(store);
  } else {
    index = rebuildIndexV2(store);
  }

  const persona = personaIdOf(parsed.meta);
  const base: JournalV2Record = {
    txid: legacy.txid,
    marker_nonce: store.fsOps.nonce(),
    agent_id: store.agentId,
    memory_id: legacy.memoryId,
    original_name: legacy.originalName,
    quarantine_name: legacy.quarantineName,
    dev: identity.dev.toString(10),
    ino: identity.ino.toString(10),
    source_bytes: bytes.length,
    source_sha256: sha256(bytes),
    source_persona_id: persona === undefined ? null : persona,
    phase: originalExists ? 'prepared' : 'quarantined',
    deletion_commit_seq: null,
    prepared_at: legacy.stagedAt,
    // The legacy format has only stagedAt. For Q-present classification this is
    // the only timestamp available; it is not independent proof of a rename.
    quarantined_at: originalExists ? null : legacy.stagedAt,
    index_committed_at: null,
    tombstone_at: null,
    tombstone_sha256: null,
    durability: store.fsOps.durability().dirSync === 'supported' ? 'dir_sync' : 'file_fsync_only',
  };
  const journal: JournalV2 = {
    format: 'agentmemory-deletion-journal',
    format_version: 2,
    agent_id: store.agentId,
    records: [base],
  };
  // Journal must be durable before the marker exists.
  writeJournalV2(store, journal, path);
  writeDeletionMarker(store, markerPath, {
    format: 'agentmemory-deletion-active',
    format_version: 1,
    agent_id: store.agentId,
    txid: base.txid,
    phase: base.phase,
    nonce: base.marker_nonce,
    updated_at: store.fsOps.clock().toISOString(),
  });
  // Do not restore/purge/append here. The migrated transaction is pending and
  // normal operations must fail closed until Stage 1b-4.
  return 'staged';
}

/**
 * Canonical Tombstone serializer and durable append writer.
 *
 * The writer never repairs a ledger. Every append preflights the complete root
 * ledger, writes one canonical line, fsyncs the file, optionally fsyncs the
 * root directory, then reads the whole ledger back and verifies the exact bytes.
 */

import { join } from 'node:path';
import { IntegrityError } from '../core/errors.ts';
import { syncDirectory, writeAll } from '../core/fs-safe.ts';
import { sha256 } from '../core/hash.ts';
import { TOMBSTONE_MAX_BYTES } from '../core/fsops.ts';
import type { FsOpsV1b } from '../core/fsops.ts';
import type { LocalMemoryStore } from './local-store.ts';
import { parseTombstoneLedger, readTombstoneSource } from './tombstone-ledger.ts';
import type { TombstoneRecord } from './tombstone-ledger.ts';
import { highWaterFromLedger } from '../indexing/index-v2.ts';

export interface TombstoneAppendResult {
  record: TombstoneRecord;
  line: Buffer;
  lineSha256: string;
  appended: boolean;
  bytes: number;
  ledgerSha256: string;
  durability: 'dir_sync' | 'file_fsync_only';
}

/** Fixed field order; changing this changes the canonical bytes. */
export function serializeTombstone(record: TombstoneRecord): Buffer {
  const canonical: TombstoneRecord = {
    format: record.format,
    format_version: record.format_version,
    agent_id: record.agent_id,
    memory_id: record.memory_id,
    txid: record.txid,
    deletion_commit_seq: record.deletion_commit_seq,
    deleted_at: record.deleted_at,
    source_sha256: record.source_sha256,
    source_bytes: record.source_bytes,
    source_persona_id: record.source_persona_id,
  };
  return Buffer.from(`${JSON.stringify(canonical)}\n`, 'utf8');
}

export function appendTombstone(
  store: LocalMemoryStore,
  rootReal: string,
  candidate: TombstoneRecord,
): TombstoneAppendResult {
  const path = join(rootReal, 'tombstones.jsonl');
  const ops: FsOpsV1b = store.fsOps;
  const source = readTombstoneSource(rootReal, ops);

  const existingTx = source.ledger.lines.find((line) => line.record.txid === candidate.txid);
  if (existingTx !== undefined) {
    const expectedLine = serializeTombstone(candidate);
    if (existingTx.raw.equals(expectedLine)) {
      return {
        record: existingTx.record,
        line: existingTx.raw,
        lineSha256: sha256(existingTx.raw),
        appended: false,
        bytes: source.ledger.bytes,
        ledgerSha256: source.ledger.sha256,
        durability: ops.durability().dirSync === 'supported' ? 'dir_sync' : 'file_fsync_only',
      };
    }
    throw new IntegrityError(`tombstone txid ${candidate.txid} already exists with different bytes`);
  }
  const duplicateMemory = source.ledger.records.some(
    (record) =>
      record.agent_id === candidate.agent_id && record.memory_id === candidate.memory_id,
  );
  if (duplicateMemory) {
    throw new IntegrityError(
      `tombstone for ${candidate.agent_id}/${candidate.memory_id} already exists with a different txid`,
    );
  }

  const expected = highWaterFromLedger(source.ledger, candidate.agent_id).seq + 1;
  if (candidate.deletion_commit_seq !== expected) {
    throw new IntegrityError(
      `tombstone seq ${candidate.deletion_commit_seq} does not equal ledger max + 1 (${expected})`,
    );
  }

  const line = serializeTombstone(candidate);
  // Verify the generated line in ledger context; per-Agent seq continuity is
  // only meaningful for the whole ledger.
  const parsed = parseTombstoneLedger(Buffer.concat([source.ledger.raw, line]));
  if (parsed.records[parsed.records.length - 1]?.txid !== candidate.txid) {
    throw new IntegrityError('generated tombstone line failed the ledger parser');
  }
  if (source.ledger.bytes + line.length > TOMBSTONE_MAX_BYTES) {
    throw new IntegrityError(`tombstone ledger would exceed ${TOMBSTONE_MAX_BYTES} bytes`);
  }

  const fd = ops.openAppend(path, rootReal);
  let closeError: unknown = null;
  try {
    writeAll(fd, line, ops);
    ops.fsync(fd);
  } finally {
    try {
      ops.close(fd);
    } catch (error) {
      closeError = error;
    }
  }
  if (closeError !== null) throw closeError;

  let durability: TombstoneAppendResult['durability'] = 'file_fsync_only';
  if (ops.durability().dirSync === 'supported') {
    if (syncDirectory(ops, rootReal) !== 'dir_sync') {
      throw new IntegrityError('root directory sync was not achieved');
    }
    durability = 'dir_sync';
  }

  const readback = readTombstoneSource(rootReal, ops);
  const written = readback.ledger.lines.find((entry) => entry.record.txid === candidate.txid);
  if (written === undefined || !written.raw.equals(line)) {
    throw new IntegrityError('tombstone append readback did not find the exact canonical line');
  }
  if (readback.ledger.bytes !== source.ledger.bytes + line.length) {
    throw new IntegrityError('tombstone ledger size changed by an unexpected amount');
  }
  return {
    record: written.record,
    line: written.raw,
    lineSha256: sha256(written.raw),
    appended: true,
    bytes: readback.ledger.bytes,
    ledgerSha256: readback.ledger.sha256,
    durability,
  };
}

/**
 * Index v2: entries plus the deletion commit high-water.
 *
 * The high-water is derived from the full validated Tombstone ledger. It must
 * survive ordinary reindexing and must not be inferred from Index v1.
 */

import { basename, relative } from 'node:path';
import { agentIndexPath } from '../core/paths.ts';
import { lstatOrNull, readFileVerified, syncDirectory, writeFileAtomic } from '../core/fs-safe.ts';
import { IntegrityError } from '../core/errors.ts';
import { isCanonicalUtc, findDuplicateJsonKey, isRecord } from '../backup/json.ts';
import { kindOf, personaIdOf, sourceRefsOf, statusOf } from '../core/meta.ts';
import type {
  IndexEntry,
  MemoryIndexV1,
  MemoryIndexV2,
  MemoryRecord,
} from '../core/memory-types.ts';
import type { LocalMemoryStore } from '../storage/local-store.ts';
import type { TombstoneLedger } from '../storage/tombstone-ledger.ts';
import type { FsOpsV1b } from '../core/fsops.ts';

const TXID_RE = /^del-[a-z0-9]+-[0-9a-f]{8}$/;
const FIELDS = new Set([
  'version',
  'agentId',
  'generatedAt',
  'last_committed_transaction_id',
  'deletion_commit_seq',
  'entries',
]);

export interface HighWater {
  seq: number;
  lastTxid: string | null;
}

export function highWaterFromLedger(ledger: TombstoneLedger, agentId: string): HighWater {
  let seq = 0;
  let lastTxid: string | null = null;
  for (const record of ledger.records) {
    if (record.agent_id !== agentId) continue;
    if (record.deletion_commit_seq !== seq + 1) {
      throw new IntegrityError(
        `tombstone sequence for ${agentId} is not contiguous at ${record.deletion_commit_seq}`,
      );
    }
    seq = record.deletion_commit_seq;
    lastTxid = record.txid;
  }
  return { seq, lastTxid };
}

function toIndexPath(store: LocalMemoryStore, filePath: string): string {
  return relative(store.root, filePath).replace(/\\/g, '/');
}

export function entriesFromRecords(
  store: LocalMemoryStore,
  records: readonly MemoryRecord[],
): IndexEntry[] {
  return records.map((record) => ({
    id: record.meta.id,
    ...(personaIdOf(record.meta) === undefined ? {} : { personaId: personaIdOf(record.meta) }),
    kind: kindOf(record.meta),
    title: record.meta.title,
    sourceRefs: sourceRefsOf(record.meta),
    eventTime: record.meta.eventTime,
    recordedAt: record.meta.recordedAt,
    status: statusOf(record.meta),
    sha256: record.digest,
    path: toIndexPath(store, record.filePath),
  }));
}

export function buildIndexV2(
  store: LocalMemoryStore,
  records: readonly MemoryRecord[],
  highWater: HighWater,
  generatedAt = new Date().toISOString(),
): MemoryIndexV2 {
  if (highWater.seq === 0 && highWater.lastTxid !== null) {
    throw new IntegrityError('index v2 high-water has seq 0 but a non-null txid');
  }
  if (highWater.seq > 0 && (highWater.lastTxid === null || !TXID_RE.test(highWater.lastTxid))) {
    throw new IntegrityError('index v2 high-water has a non-zero seq but an invalid txid');
  }
  return {
    version: 2,
    agentId: store.agentId,
    generatedAt,
    last_committed_transaction_id: highWater.lastTxid,
    deletion_commit_seq: highWater.seq,
    entries: entriesFromRecords(store, records),
  };
}

function soundEntries(value: unknown): value is IndexEntry[] {
  if (!Array.isArray(value)) return false;
  return value.every(
    (entry) =>
      typeof entry === 'object' &&
      entry !== null &&
      typeof (entry as IndexEntry).id === 'string' &&
      typeof (entry as IndexEntry).sha256 === 'string' &&
      typeof (entry as IndexEntry).path === 'string',
  );
}

export function parseIndexV2(text: string, agentId: string): MemoryIndexV2 {
  const duplicate = findDuplicateJsonKey(text);
  if (duplicate !== null) throw new IntegrityError(`index v2 has a duplicate key: ${duplicate}`);
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch {
    throw new IntegrityError('index v2 is not valid JSON');
  }
  if (!isRecord(raw)) throw new IntegrityError('index v2 must be an object');
  for (const key of Object.keys(raw)) {
    if (!FIELDS.has(key)) throw new IntegrityError(`index v2 has an unknown field: ${key}`);
  }
  for (const key of FIELDS) {
    if (!(key in raw)) throw new IntegrityError(`index v2 is missing field: ${key}`);
  }
  if (raw['version'] !== 2) throw new IntegrityError('index version must be 2');
  if (raw['agentId'] !== agentId) throw new IntegrityError('index agentId does not match the store');
  if (!isCanonicalUtc(raw['generatedAt'])) throw new IntegrityError('index generatedAt is not canonical UTC');
  const seq = raw['deletion_commit_seq'];
  if (typeof seq !== 'number' || !Number.isSafeInteger(seq) || seq < 0) {
    throw new IntegrityError('index deletion_commit_seq must be a non-negative safe integer');
  }
  const last = raw['last_committed_transaction_id'];
  if (last !== null && (typeof last !== 'string' || !TXID_RE.test(last))) {
    throw new IntegrityError('index last_committed_transaction_id is invalid');
  }
  if ((seq === 0) !== (last === null)) {
    throw new IntegrityError('index seq/last_committed_transaction_id disagree');
  }
  if (!soundEntries(raw['entries'])) throw new IntegrityError('index entries are malformed');
  return {
    version: 2,
    agentId,
    generatedAt: raw['generatedAt'] as string,
    last_committed_transaction_id: last,
    deletion_commit_seq: seq,
    entries: raw['entries'],
  };
}

export type IndexReadState =
  | { kind: 'missing' }
  | { kind: 'v1'; value: MemoryIndexV1 }
  | { kind: 'v2'; value: MemoryIndexV2 };

/** Read an index without treating corruption as absence. */
export function readIndexState(
  store: LocalMemoryStore,
  ops: FsOpsV1b = store.fsOps,
): IndexReadState {
  const file = agentIndexPath(store.root, store.agentId);
  if (lstatOrNull(file, ops) === null) return { kind: 'missing' };
  const text = readFileVerified(file, 'index file', ops).toString('utf8');
  const duplicate = findDuplicateJsonKey(text);
  if (duplicate !== null) throw new IntegrityError(`index has a duplicate key: ${duplicate}`);
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch {
    throw new IntegrityError('index is not valid JSON');
  }
  if (!isRecord(raw)) throw new IntegrityError('index must be an object');
  if (raw['version'] === 2) return { kind: 'v2', value: parseIndexV2(text, store.agentId) };
  if (raw['version'] === 1) {
    if (raw['agentId'] !== store.agentId || !soundEntries(raw['entries'])) {
      throw new IntegrityError('index v1 is malformed');
    }
    return {
      kind: 'v1',
      value: {
        version: 1,
        agentId: store.agentId,
        generatedAt: raw['generatedAt'] as string,
        entries: raw['entries'],
      },
    };
  }
  throw new IntegrityError('index version is unsupported');
}

export function readIndexV2(
  store: LocalMemoryStore,
  ops: FsOpsV1b = store.fsOps,
): MemoryIndexV2 | null {
  const file = agentIndexPath(store.root, store.agentId);
  let text: string;
  try {
    text = readFileVerified(file, 'index file', ops).toString('utf8');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null;
    throw error;
  }
  return parseIndexV2(text, store.agentId);
}

export function writeIndexV2(store: LocalMemoryStore, index: MemoryIndexV2): MemoryIndexV2 {
  if (index.agentId !== store.agentId) throw new IntegrityError('index agentId mismatch');
  const dir = store.agentDirPath();
  writeFileAtomic(dir, basename(agentIndexPath(store.root, store.agentId)), `${JSON.stringify(index, null, 2)}\n`, store.fsOps);
  syncDirectory(store.fsOps, dir);
  const text = readFileVerified(agentIndexPath(store.root, store.agentId), 'index file', store.fsOps).toString('utf8');
  const readback = parseIndexV2(text, store.agentId);
  if (JSON.stringify(readback) !== JSON.stringify(index)) {
    throw new IntegrityError('index v2 readback does not match the written index');
  }
  return readback;
}

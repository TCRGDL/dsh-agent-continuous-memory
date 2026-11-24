/**
 * Deletion Journal v2: strict envelope, record schema and atomic writer.
 *
 * The journal is the transaction identity/phase authority. Tombstones prove
 * durable history, the index proves the current commit high-water, and the
 * active marker is only liveness. This module deliberately has no recovery
 * decision: Stage 1b-3 writes forward, Stage 1b-4 recovers.
 */

import { basename, dirname } from 'node:path';
import { assertAgentId, assertMemoryId } from '../core/access-policy.ts';
import {
  JournalCorruptError,
} from '../core/errors.ts';
import type { AppError } from '../core/errors.ts';
import {
  lstatOrNull,
  readFileVerified,
  syncDirectory,
  writeFileAtomic,
} from '../core/fs-safe.ts';
import type { FsOpsV1b } from '../core/fsops.ts';
import { isCanonicalUtc, findDuplicateJsonKey, isRecord } from '../backup/json.ts';
import type { LocalMemoryStore } from './local-store.ts';

export const DELETION_JOURNAL_MAX_BYTES = 64 * 1024;

export type DeletionPhase = 'prepared' | 'quarantined' | 'index_committed' | 'cleanup_pending';

export interface JournalV2Record {
  txid: string;
  marker_nonce: string;
  agent_id: string;
  memory_id: string;
  original_name: string;
  quarantine_name: string;
  dev: string;
  ino: string;
  source_bytes: number;
  source_sha256: string;
  source_persona_id: string | null;
  phase: DeletionPhase;
  deletion_commit_seq: number | null;
  prepared_at: string;
  quarantined_at: string | null;
  index_committed_at: string | null;
  tombstone_at: string | null;
  tombstone_sha256: string | null;
  durability: 'dir_sync' | 'file_fsync_only';
}

export interface JournalV2 {
  format: 'agentmemory-deletion-journal';
  format_version: 2;
  agent_id: string;
  records: JournalV2Record[];
}

export type JournalFile =
  | { kind: 'v2'; value: JournalV2 }
  | { kind: 'v1'; records: unknown[] };

const RECORD_FIELDS = new Set([
  'txid',
  'marker_nonce',
  'agent_id',
  'memory_id',
  'original_name',
  'quarantine_name',
  'dev',
  'ino',
  'source_bytes',
  'source_sha256',
  'source_persona_id',
  'phase',
  'deletion_commit_seq',
  'prepared_at',
  'quarantined_at',
  'index_committed_at',
  'tombstone_at',
  'tombstone_sha256',
  'durability',
]);
const ENVELOPE_FIELDS = new Set(['format', 'format_version', 'agent_id', 'records']);
const PHASES = new Set<DeletionPhase>([
  'prepared',
  'quarantined',
  'index_committed',
  'cleanup_pending',
]);
const TXID_RE = /^del-[a-z0-9]+-[0-9a-f]{8}$/;
const NONCE_RE = /^[0-9a-f]{16}$/;
const HASH_RE = /^[0-9a-f]{64}$/;
const DECIMAL_RE = /^(0|[1-9][0-9]*)$/;
const PERSONA_RE = /^[a-z0-9][a-z0-9_-]{0,31}$/;

function fail(message: string, details: string[] = []): never {
  throw new JournalCorruptError(message, details);
}

function stringField(record: Record<string, unknown>, key: string, label: string): string {
  const value = record[key];
  if (typeof value !== 'string' || value.length === 0) fail(`${label}.${key} must be a non-empty string`);
  return value;
}

function nullableString(record: Record<string, unknown>, key: string, label: string): string | null {
  const value = record[key];
  if (value === null) return null;
  if (typeof value !== 'string' || value.length === 0) fail(`${label}.${key} must be null or a non-empty string`);
  return value;
}

function checkPhaseShape(record: JournalV2Record, label: string): void {
  const need = (value: unknown, field: string): void => {
    if (value === null) fail(`${label}.${field} is required for phase ${record.phase}`);
  };
  need(record.prepared_at, 'prepared_at');
  if (record.phase === 'prepared') {
    if (record.quarantined_at !== null) fail(`${label}.quarantined_at must be null in prepared`);
    if (record.deletion_commit_seq !== null) fail(`${label}.deletion_commit_seq must be null in prepared`);
    if (record.index_committed_at !== null) fail(`${label}.index_committed_at must be null in prepared`);
    if (record.tombstone_at !== null || record.tombstone_sha256 !== null) {
      fail(`${label} has tombstone evidence before quarantine/index commit`);
    }
  }
  if (record.phase === 'quarantined') {
    need(record.quarantined_at, 'quarantined_at');
    if (record.deletion_commit_seq !== null) fail(`${label}.deletion_commit_seq must be null in quarantined`);
    if (record.index_committed_at !== null) fail(`${label}.index_committed_at must be null in quarantined`);
    if (record.tombstone_at !== null || record.tombstone_sha256 !== null) {
      fail(`${label} has tombstone evidence before index commit`);
    }
  }
  if (record.phase === 'index_committed') {
    need(record.quarantined_at, 'quarantined_at');
    need(record.index_committed_at, 'index_committed_at');
    if (record.deletion_commit_seq === null || record.deletion_commit_seq < 1) {
      fail(`${label}.deletion_commit_seq must be a positive integer in index_committed`);
    }
    if (record.tombstone_at !== null && !isCanonicalUtc(record.tombstone_at)) {
      fail(`${label}.tombstone_at must be canonical UTC when fixed`);
    }
    if (record.tombstone_sha256 !== null && !HASH_RE.test(record.tombstone_sha256)) {
      fail(`${label}.tombstone_sha256 is invalid`);
    }
    if ((record.tombstone_at === null) !== (record.tombstone_sha256 === null)) {
      fail(`${label}.tombstone_at and tombstone_sha256 must both be null or both be present`);
    }
  }
  if (record.phase === 'cleanup_pending') {
    need(record.quarantined_at, 'quarantined_at');
    need(record.index_committed_at, 'index_committed_at');
    need(record.deletion_commit_seq, 'deletion_commit_seq');
    need(record.tombstone_at, 'tombstone_at');
    need(record.tombstone_sha256, 'tombstone_sha256');
    if (record.tombstone_at === null || !isCanonicalUtc(record.tombstone_at)) fail(`${label}.tombstone_at must be canonical UTC`);
    if (record.tombstone_sha256 === null || !HASH_RE.test(record.tombstone_sha256)) fail(`${label}.tombstone_sha256 is invalid`);
    if (record.durability !== 'dir_sync') fail(`${label}.durability must be dir_sync in cleanup_pending`);
  }
}

function parseRecord(value: unknown, index: number, envelopeAgent: string): JournalV2Record {
  const label = `journal.records[${index}]`;
  if (!isRecord(value)) fail(`${label} must be an object`);
  for (const key of Object.keys(value)) {
    if (!RECORD_FIELDS.has(key)) fail(`${label} has an unknown field: ${key}`);
  }
  for (const key of RECORD_FIELDS) {
    if (!(key in value)) fail(`${label} is missing field: ${key}`);
  }

  const txid = stringField(value, 'txid', label);
  if (!TXID_RE.test(txid)) fail(`${label}.txid is invalid`);
  const nonce = stringField(value, 'marker_nonce', label);
  if (!NONCE_RE.test(nonce)) fail(`${label}.marker_nonce is invalid`);
  const agent = stringField(value, 'agent_id', label);
  try {
    assertAgentId(agent);
  } catch {
    fail(`${label}.agent_id is invalid`);
  }
  if (agent !== envelopeAgent) fail(`${label}.agent_id does not match the envelope`);
  const memoryId = stringField(value, 'memory_id', label);
  try {
    assertMemoryId(memoryId);
  } catch {
    fail(`${label}.memory_id is invalid`);
  }
  const originalName = stringField(value, 'original_name', label);
  if (originalName !== `${memoryId}.md`) fail(`${label}.original_name is invalid`);
  const quarantineName = stringField(value, 'quarantine_name', label);
  if (quarantineName !== `${memoryId}.${txid}.md`) fail(`${label}.quarantine_name is invalid`);

  const dev = stringField(value, 'dev', label);
  const ino = stringField(value, 'ino', label);
  for (const [name, raw] of [['dev', dev], ['ino', ino]] as const) {
    if (!DECIMAL_RE.test(raw)) fail(`${label}.${name} must be canonical unsigned decimal`);
    const parsed = BigInt(raw);
    if (parsed > 18446744073709551615n) fail(`${label}.${name} exceeds uint64`);
  }

  const sourceBytes = value['source_bytes'];
  if (typeof sourceBytes !== 'number' || !Number.isSafeInteger(sourceBytes) || sourceBytes < 0) {
    fail(`${label}.source_bytes must be a non-negative safe integer`);
  }
  const sourceSha = stringField(value, 'source_sha256', label);
  if (!HASH_RE.test(sourceSha)) fail(`${label}.source_sha256 is invalid`);
  const persona = nullableString(value, 'source_persona_id', label);
  if (persona !== null && !PERSONA_RE.test(persona)) fail(`${label}.source_persona_id is invalid`);

  const phase = stringField(value, 'phase', label);
  if (!PHASES.has(phase as DeletionPhase)) fail(`${label}.phase is invalid`);

  const seq = value['deletion_commit_seq'];
  if (seq !== null && (typeof seq !== 'number' || !Number.isSafeInteger(seq) || seq < 1)) {
    fail(`${label}.deletion_commit_seq must be null or a positive safe integer`);
  }
  const preparedAt = stringField(value, 'prepared_at', label);
  if (!isCanonicalUtc(preparedAt)) fail(`${label}.prepared_at must be canonical UTC`);
  for (const field of ['quarantined_at', 'index_committed_at', 'tombstone_at'] as const) {
    const raw = nullableString(value, field, label);
    if (raw !== null && !isCanonicalUtc(raw)) fail(`${label}.${field} must be canonical UTC`);
  }
  const tombstoneSha = nullableString(value, 'tombstone_sha256', label);
  if (tombstoneSha !== null && !HASH_RE.test(tombstoneSha)) fail(`${label}.tombstone_sha256 is invalid`);
  const durability = stringField(value, 'durability', label);
  if (durability !== 'dir_sync' && durability !== 'file_fsync_only') {
    fail(`${label}.durability is invalid`);
  }

  const record: JournalV2Record = {
    txid,
    marker_nonce: nonce,
    agent_id: agent,
    memory_id: memoryId,
    original_name: originalName,
    quarantine_name: quarantineName,
    dev,
    ino,
    source_bytes: sourceBytes,
    source_sha256: sourceSha,
    source_persona_id: persona,
    phase: phase as DeletionPhase,
    deletion_commit_seq: seq as number | null,
    prepared_at: preparedAt,
    quarantined_at: value['quarantined_at'] as string | null,
    index_committed_at: value['index_committed_at'] as string | null,
    tombstone_at: value['tombstone_at'] as string | null,
    tombstone_sha256: tombstoneSha,
    durability,
  };
  checkPhaseShape(record, label);
  return record;
}

/** Parse a v2 envelope; `text` must be the complete file bytes as UTF-8. */
export function parseJournalV2(text: string, expectedAgentId: string): JournalV2 {
  if (text.length > DELETION_JOURNAL_MAX_BYTES) fail('deletion journal exceeds the size limit');
  const duplicate = findDuplicateJsonKey(text);
  if (duplicate !== null) fail(`deletion journal has a duplicate key: ${duplicate}`);
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch {
    fail('deletion journal is not valid JSON');
  }
  if (!isRecord(raw)) fail('deletion journal must be a JSON object');
  for (const key of Object.keys(raw)) {
    if (!ENVELOPE_FIELDS.has(key)) fail(`deletion journal has an unknown field: ${key}`);
  }
  for (const key of ENVELOPE_FIELDS) {
    if (!(key in raw)) fail(`deletion journal is missing field: ${key}`);
  }
  if (raw['format'] !== 'agentmemory-deletion-journal') fail('deletion journal format is invalid');
  if (raw['format_version'] !== 2) fail('deletion journal format_version must be 2');
  const agent = raw['agent_id'];
  if (typeof agent !== 'string') fail('deletion journal agent_id must be a string');
  if (agent !== expectedAgentId) fail('deletion journal agent_id does not match the store');
  try {
    assertAgentId(agent);
  } catch {
    fail('deletion journal agent_id is invalid');
  }
  if (!Array.isArray(raw['records'])) fail('deletion journal records must be an array');
  if (raw['records'].length > 1) fail('deletion journal may contain at most one non-terminal record');
  const records = raw['records'].map((entry, index) => parseRecord(entry, index, agent));
  return {
    format: 'agentmemory-deletion-journal',
    format_version: 2,
    agent_id: agent,
    records,
  };
}

export function serializeJournalV2(value: JournalV2): string {
  return `${JSON.stringify(value, null, 2)}\n`;
}

export function readJournalFile(path: string, expectedAgentId: string, ops: FsOpsV1b): JournalV2 | null {
  if (lstatOrNull(path, ops) === null) return null;
  let text: string;
  try {
    text = readFileVerified(path, 'deletion journal', ops).toString('utf8');
  } catch (error) {
    throw new JournalCorruptError(
      'the deletion journal exists but cannot be read safely',
      [error instanceof Error ? error.message : String(error)],
    );
  }
  return parseJournalV2(text, expectedAgentId);
}

export function writeJournalV2(
  store: LocalMemoryStore,
  value: JournalV2,
  path: string,
): void {
  const text = serializeJournalV2(value);
  writeFileAtomic(dirname(path), path.slice(path.lastIndexOf('\\') + 1), text, store.fsOps);
  syncDirectory(store.fsOps, dirname(path));
  const readback = readJournalFile(path, value.agent_id, store.fsOps);
  if (readback === null) throw new JournalCorruptError('deletion journal disappeared after write');
  if (JSON.stringify(readback) !== JSON.stringify(value)) {
    throw new JournalCorruptError('deletion journal readback does not match the written envelope');
  }
}

export function emptyJournalV2(agentId: string): JournalV2 {
  return {
    format: 'agentmemory-deletion-journal',
    format_version: 2,
    agent_id: agentId,
    records: [],
  };
}

export function journalErrorDetails(error: unknown): string[] {
  return error instanceof Error ? [error.name, error.message] : [String(error)];
}

export type { AppError };

/** Read either the legacy v1 array shape or a v2 envelope without converting. */
export function readJournalFileAny(
  path: string,
  expectedAgentId: string,
  ops: FsOpsV1b,
): JournalFile | null {
  if (lstatOrNull(path, ops) === null) return null;
  let text: string;
  try {
    text = readFileVerified(path, 'deletion journal', ops).toString('utf8');
  } catch (error) {
    throw new JournalCorruptError(
      'the deletion journal exists but cannot be read safely',
      [error instanceof Error ? error.message : String(error)],
    );
  }
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch {
    fail('deletion journal is not valid JSON');
  }
  if (Array.isArray(raw)) return { kind: 'v1', records: raw };
  return { kind: 'v2', value: parseJournalV2(text, expectedAgentId) };
}

/**
 * Strict, bounded Tombstone JSONL parser and source-ledger reader.
 *
 * This module is the single schema implementation used by Backup/Export
 * verification, creation, and (later) 1b-3/1b-5. It never repairs or rewrites
 * the ledger: callers receive the original line buffers, including LF.
 */

import { sha256 } from '../core/hash.ts';
import { isCanonicalUtc, findDuplicateJsonKey, isRecord } from '../backup/json.ts';
import { assertAgentId, assertMemoryId } from '../core/access-policy.ts';
import { nodeFsOps, TOMBSTONE_MAX_BYTES } from '../core/fsops.ts';
import type { FsOpsV1b } from '../core/fsops.ts';
import { join } from 'node:path';

export interface TombstoneRecord {
  format: 'agentmemory-tombstone';
  format_version: 1;
  agent_id: string;
  memory_id: string;
  txid: string;
  deletion_commit_seq: number;
  deleted_at: string;
  source_sha256: string;
  source_bytes: number;
  source_persona_id: string | null;
}

export interface TombstoneLine {
  record: TombstoneRecord;
  /** Exactly the bytes of this line, including the final LF. */
  raw: Buffer;
}

export interface TombstoneLedger {
  records: TombstoneRecord[];
  lines: TombstoneLine[];
  bytes: number;
  sha256: string;
  /** Raw original ledger bytes; empty for an absent/empty ledger. */
  raw: Buffer;
}

export class TombstoneLedgerError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'TombstoneLedgerError';
  }
}

const HEX = /^[0-9a-f]{64}$/;
const TXID = /^del-[a-z0-9]+-[0-9a-f]{8}$/;
const PERSONA = /^[a-z0-9][a-z0-9_-]{0,31}$/;
const FIELDS = new Set([
  'format',
  'format_version',
  'agent_id',
  'memory_id',
  'txid',
  'deletion_commit_seq',
  'deleted_at',
  'source_sha256',
  'source_bytes',
  'source_persona_id',
]);
const decoder = new TextDecoder('utf-8', { fatal: true });

function fail(message: string): never {
  throw new TombstoneLedgerError(message);
}

function positiveInt(value: unknown, label: string): number {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 1) {
    fail(`${label} must be a positive safe integer`);
  }
  return value;
}

function nonNegativeInt(value: unknown, label: string): number {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 0) {
    fail(`${label} must be a non-negative safe integer`);
  }
  return value;
}

function parseLine(raw: Buffer, lineNumber: number): TombstoneRecord {
  let text: string;
  try {
    text = decoder.decode(raw.subarray(0, raw.length - 1));
  } catch {
    fail(`tombstone line ${lineNumber} is not valid UTF-8`);
  }
  const duplicate = findDuplicateJsonKey(text);
  if (duplicate !== null) fail(`tombstone line ${lineNumber} has a duplicate key: ${duplicate}`);
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch {
    fail(`tombstone line ${lineNumber} is not valid JSON`);
  }
  if (!isRecord(value)) fail(`tombstone line ${lineNumber} must be a JSON object`);
  for (const key of Object.keys(value)) {
    if (!FIELDS.has(key)) fail(`tombstone line ${lineNumber} has an unknown field: ${key}`);
  }
  for (const key of FIELDS) {
    if (!(key in value)) fail(`tombstone line ${lineNumber} is missing field: ${key}`);
  }
  if (value['format'] !== 'agentmemory-tombstone') fail(`tombstone line ${lineNumber} has the wrong format`);
  if (value['format_version'] !== 1) fail(`tombstone line ${lineNumber} has the wrong format_version`);
  const agentId = value['agent_id'];
  const memoryId = value['memory_id'];
  if (typeof agentId !== 'string') fail(`tombstone line ${lineNumber} agent_id must be a string`);
  if (typeof memoryId !== 'string') fail(`tombstone line ${lineNumber} memory_id must be a string`);
  try {
    assertAgentId(agentId);
    assertMemoryId(memoryId);
  } catch (error) {
    fail(`tombstone line ${lineNumber} has an invalid id: ${error instanceof Error ? error.message : String(error)}`);
  }
  const txid = value['txid'];
  if (typeof txid !== 'string' || !TXID.test(txid)) fail(`tombstone line ${lineNumber} txid is invalid`);
  const seq = positiveInt(value['deletion_commit_seq'], `tombstone line ${lineNumber} deletion_commit_seq`);
  if (!isCanonicalUtc(value['deleted_at'])) {
    fail(`tombstone line ${lineNumber} deleted_at must be canonical UTC`);
  }
  const sourceSha = value['source_sha256'];
  if (typeof sourceSha !== 'string' || !HEX.test(sourceSha)) {
    fail(`tombstone line ${lineNumber} source_sha256 is invalid`);
  }
  const sourceBytes = nonNegativeInt(value['source_bytes'], `tombstone line ${lineNumber} source_bytes`);
  const persona = value['source_persona_id'];
  if (persona !== null && (typeof persona !== 'string' || !PERSONA.test(persona))) {
    fail(`tombstone line ${lineNumber} source_persona_id is invalid`);
  }
  return {
    format: 'agentmemory-tombstone',
    format_version: 1,
    agent_id: agentId,
    memory_id: memoryId,
    txid,
    deletion_commit_seq: seq,
    deleted_at: value['deleted_at'] as string,
    source_sha256: sourceSha,
    source_bytes: sourceBytes,
    source_persona_id: persona,
  };
}

/** Parse and validate a whole ledger from its original bytes. */
export function parseTombstoneLedger(bytes: Buffer): TombstoneLedger {
  if (bytes.length > TOMBSTONE_MAX_BYTES) {
    fail(`tombstone ledger exceeds ${TOMBSTONE_MAX_BYTES} bytes`);
  }
  if (bytes.length === 0) {
    return { records: [], lines: [], bytes: 0, sha256: sha256(bytes), raw: bytes };
  }
  if (bytes[0] === 0xef && bytes[1] === 0xbb && bytes[2] === 0xbf) {
    fail('tombstone ledger must not start with a UTF-8 BOM');
  }
  if (bytes.includes(0x0d)) fail('tombstone ledger must use LF line endings only');

  const lines: TombstoneLine[] = [];
  const txids = new Set<string>();
  const memories = new Set<string>();
  const lastSeq = new Map<string, number>();
  let start = 0;
  let lineNumber = 0;
  for (let index = 0; index < bytes.length; index += 1) {
    if (bytes[index] !== 0x0a) continue;
    lineNumber += 1;
    const raw = bytes.subarray(start, index + 1);
    start = index + 1;
    if (raw.length === 1) fail(`tombstone line ${lineNumber} is empty`);
    const record = parseLine(raw, lineNumber);
    if (txids.has(record.txid)) fail(`duplicate txid in tombstone ledger: ${record.txid}`);
    txids.add(record.txid);
    const memoryKey = `${record.agent_id}\u0000${record.memory_id}`;
    if (memories.has(memoryKey)) {
      fail(`duplicate (agent_id, memory_id) in tombstone ledger: ${record.agent_id}/${record.memory_id}`);
    }
    memories.add(memoryKey);
    const expected = (lastSeq.get(record.agent_id) ?? 0) + 1;
    if (record.deletion_commit_seq !== expected) {
      fail(
        `tombstone sequence for ${record.agent_id} is not contiguous: expected ${expected}, got ${record.deletion_commit_seq}`,
      );
    }
    lastSeq.set(record.agent_id, record.deletion_commit_seq);
    lines.push({ record, raw });
  }
  if (start !== bytes.length) fail('tombstone ledger must end with a LF');
  return {
    records: lines.map((line) => line.record),
    lines,
    bytes: bytes.length,
    sha256: sha256(bytes),
    raw: bytes,
  };
}

export interface LedgerSource {
  present: boolean;
  bytes: Buffer;
  ledger: TombstoneLedger;
}

/**
 * Read `<root>/tombstones.jsonl` with the injected FsOps. An absent file is the
 * only error that maps to an empty ledger. The source file is never created.
 */
export function readTombstoneSource(
  rootReal: string,
  ops: FsOpsV1b = nodeFsOps,
): LedgerSource {
  const path = join(rootReal, 'tombstones.jsonl');
  let before;
  try {
    before = ops.lstat(path);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
      return { present: false, bytes: Buffer.alloc(0), ledger: parseTombstoneLedger(Buffer.alloc(0)) };
    }
    throw error;
  }
  if (before.isSymbolicLink() || !before.isFile()) {
    throw new TombstoneLedgerError('tombstones.jsonl is not a plain file');
  }
  if (before.nlink > 1n) throw new TombstoneLedgerError('tombstones.jsonl must not be a hard link');
  if (before.size > BigInt(TOMBSTONE_MAX_BYTES)) {
    throw new TombstoneLedgerError(`tombstone ledger exceeds ${TOMBSTONE_MAX_BYTES} bytes`);
  }
  const fd = ops.openRead(path);
  let bytes: Buffer;
  try {
    const opened = ops.fstat(fd);
    if (
      opened.dev !== before.dev ||
      opened.ino !== before.ino ||
      !opened.isFile() ||
      opened.nlink > 1n ||
      opened.size !== before.size
    ) {
      throw new TombstoneLedgerError('tombstones.jsonl changed while it was being opened');
    }
    bytes = ops.readAll(fd);
    const afterRead = ops.fstat(fd);
    if (
      afterRead.dev !== before.dev ||
      afterRead.ino !== before.ino ||
      !afterRead.isFile() ||
      afterRead.nlink > 1n ||
      afterRead.size !== before.size
    ) {
      throw new TombstoneLedgerError('tombstones.jsonl changed while it was being read');
    }
  } finally {
    ops.close(fd);
  }
  const after = ops.lstat(path);
  if (
    after.dev !== before.dev ||
    after.ino !== before.ino ||
    !after.isFile() ||
    after.nlink > 1n ||
    after.size !== before.size ||
    bytes.length !== Number(before.size)
  ) {
    throw new TombstoneLedgerError('tombstones.jsonl changed while it was being read');
  }
  return { present: true, bytes, ledger: parseTombstoneLedger(bytes) };
}

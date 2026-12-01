import { join } from 'node:path';
import { readdirSync, unlinkSync } from 'node:fs';
import { IntegrityError, NotFoundError, ValidationError } from '../core/errors.ts';
import { ensureSafeSubdir, lstatOrNull, readFileVerified, writeFileAtomic } from '../core/fs-safe.ts';
import { withFileLock } from '../core/file-lock.ts';
import { sha256 } from '../core/hash.ts';
import { assertAgentId } from '../core/access-policy.ts';

export const TOMBSTONE_FORMAT = 'agentmemory-entry-tombstone' as const;
export const TOMBSTONE_VERSION = 1 as const;
export const TOMBSTONE_LEDGER = 'ledger.jsonl' as const;
const TOMBSTONE_FIELDS = new Set([
  'format',
  'format_version',
  'agent_id',
  'id',
  'deleted_at',
  'epoch',
  'path',
  'sha256',
  'bytes',
]);

export interface TombstoneRecord {
  format: typeof TOMBSTONE_FORMAT;
  format_version: typeof TOMBSTONE_VERSION;
  agent_id: string;
  id: string;
  deleted_at: string;
  epoch: number;
  path: string;
  sha256: string;
  bytes: number;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

export function parseTombstone(text: string, expectedId?: string): TombstoneRecord {
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch {
    throw new IntegrityError('tombstone is not valid JSON');
  }
  if (!isRecord(value)) throw new IntegrityError('tombstone must be an object');
  for (const key of Object.keys(value)) {
    if (!TOMBSTONE_FIELDS.has(key)) throw new IntegrityError(`tombstone has unknown field: ${key}`);
  }
  for (const key of TOMBSTONE_FIELDS) {
    if (!(key in value)) throw new IntegrityError(`tombstone is missing field: ${key}`);
  }
  if (value['format'] !== TOMBSTONE_FORMAT) throw new IntegrityError('tombstone format is invalid');
  if (value['format_version'] !== TOMBSTONE_VERSION) {
    throw new IntegrityError('tombstone format_version is invalid');
  }
  const agentId = value['agent_id'];
  const id = value['id'];
  if (typeof agentId !== 'string' || typeof id !== 'string') {
    throw new IntegrityError('tombstone ids must be strings');
  }
  assertAgentId(agentId);
  if (expectedId !== undefined && id !== expectedId) {
    throw new IntegrityError(`tombstone id does not match its filename: ${expectedId}`);
  }
  if (id.startsWith('.') || id.includes('/') || id.includes('\\')) {
    throw new IntegrityError('tombstone id is not a safe file name');
  }
  if (typeof value['deleted_at'] !== 'string' || Number.isNaN(Date.parse(value['deleted_at']))) {
    throw new IntegrityError('tombstone deleted_at is invalid');
  }
  if (!Number.isSafeInteger(value['epoch']) || (value['epoch'] as number) < 1) {
    throw new IntegrityError('tombstone epoch is invalid');
  }
  if (
    typeof value['path'] !== 'string' ||
    !value['path'].startsWith('entries/') ||
    value['path'].split('/').some((part) => part === '' || part === '.' || part === '..')
  ) {
    throw new IntegrityError('tombstone path is invalid');
  }
  if (typeof value['sha256'] !== 'string' || !/^[0-9a-f]{64}$/.test(value['sha256'])) {
    throw new IntegrityError('tombstone sha256 is invalid');
  }
  if (!Number.isSafeInteger(value['bytes']) || (value['bytes'] as number) < 0) {
    throw new IntegrityError('tombstone bytes is invalid');
  }
  return value as unknown as TombstoneRecord;
}

export function parseTombstoneLedger(text: string): TombstoneRecord[] {
  const records: TombstoneRecord[] = [];
  const lines = text.split('\n');
  for (const [index, line] of lines.entries()) {
    if (line === '') continue;
    try {
      records.push(parseTombstone(line));
    } catch (error) {
      throw new IntegrityError(`ledger line ${index + 1} is invalid: ${error instanceof Error ? error.message : String(error)}`);
    }
  }
  return records;
}

function insertUnique(records: Map<string, TombstoneRecord>, record: TombstoneRecord): void {
  const previous = records.get(record.id);
  if (previous === undefined) {
    records.set(record.id, record);
    return;
  }
  if (
    previous.epoch !== record.epoch ||
    previous.agent_id !== record.agent_id ||
    previous.deleted_at !== record.deleted_at ||
    previous.path !== record.path ||
    previous.sha256 !== record.sha256 ||
    previous.bytes !== record.bytes
  ) {
    throw new IntegrityError(`conflicting tombstones for ${record.id}`);
  }
}

export function readTombstones(root: string): TombstoneRecord[] {
  const dir = ensureSafeSubdir(root, ['tombstones'], false);
  if (dir === null) return [];
  const records = new Map<string, TombstoneRecord>();
  const ledgerPath = join(dir, TOMBSTONE_LEDGER);
  if (lstatOrNull(ledgerPath) !== null) {
    const text = readFileVerified(ledgerPath, TOMBSTONE_LEDGER).toString('utf8');
    for (const record of parseTombstoneLedger(text)) insertUnique(records, record);
  }
  for (const name of readdirSync(dir).sort()) {
    if (name === TOMBSTONE_LEDGER) continue;
    if (!name.endsWith('.json') || name.startsWith('.')) {
      throw new IntegrityError(`unexpected file in tombstones/: ${name}`);
    }
    const id = name.slice(0, -'.json'.length);
    const path = join(dir, name);
    const data = readFileVerified(path, `tombstone ${id}`).toString('utf8');
    insertUnique(records, parseTombstone(data, id));
  }
  return [...records.values()].sort((left, right) => left.epoch - right.epoch || left.id.localeCompare(right.id));
}

export function writeTombstoneLedger(root: string, records: readonly TombstoneRecord[]): void {
  const dir = ensureSafeSubdir(root, ['tombstones'], true);
  if (dir === null) throw new IntegrityError('could not create tombstones directory');
  const sorted = [...records].sort((left, right) => left.epoch - right.epoch || left.id.localeCompare(right.id));
  writeFileAtomic(
    dir,
    TOMBSTONE_LEDGER,
    sorted.map((record) => JSON.stringify(record)).join('\n') + (sorted.length === 0 ? '' : '\n'),
  );
}

/** Move per-Entry tombstones into the compacted ledger without dropping records. */
export function compactTombstones(root: string): { moved: number; ledger: number } {
  return withFileLock(root, () => {
    const all = readTombstones(root);
    const dir = ensureSafeSubdir(root, ['tombstones'], false);
    if (dir === null) return { moved: 0, ledger: 0 };
    const individuals = readdirSync(dir).filter((name) => name.endsWith('.json') && !name.startsWith('.'));
    if (individuals.length === 0) return { moved: 0, ledger: all.length };
    writeTombstoneLedger(root, all);
    for (const name of individuals) unlinkSync(join(dir, name));
    return { moved: individuals.length, ledger: all.length };
  });
}

export function tombstonePath(root: string, id: string): string {
  if (id.startsWith('.') || id.includes('/') || id.includes('\\')) {
    throw new ValidationError('tombstone id is not a safe file name');
  }
  return join(root, 'tombstones', `${id}.json`);
}

/** Write the tombstone before removing the Entry. */
export function writeTombstone(root: string, record: TombstoneRecord): void {
  const dir = ensureSafeSubdir(root, ['tombstones'], true);
  if (dir === null) throw new IntegrityError('could not create tombstones directory');
  const path = tombstonePath(root, record.id);
  if (lstatOrNull(path) !== null) throw new ValidationError(`entry is already deleted: ${record.id}`);
  if (readTombstones(root).some((existing) => existing.id === record.id)) {
    throw new ValidationError(`entry is already deleted: ${record.id}`);
  }
  writeFileAtomic(dir, `${record.id}.json`, JSON.stringify(record, null, 2) + '\n');
}

export function deleteEntryFile(root: string, record: TombstoneRecord): void {
  const path = join(root, record.path);
  const current = readFileVerified(path, `entry ${record.id}`);
  const currentHash = sha256(current);
  if (currentHash !== record.sha256 || current.length !== record.bytes) {
    throw new IntegrityError(`entry changed before deletion: ${record.id}`);
  }
  unlinkSync(path);
}

export function buildTombstone(
  root: string,
  agentId: string,
  id: string,
  epoch: number,
  entryPath: string,
  entryBytes: Buffer,
  now: Date,
): TombstoneRecord {
  const record: TombstoneRecord = {
    format: TOMBSTONE_FORMAT,
    format_version: TOMBSTONE_VERSION,
    agent_id: agentId,
    id,
    deleted_at: now.toISOString(),
    epoch,
    path: entryPath,
    sha256: sha256(entryBytes),
    bytes: entryBytes.length,
  };
  if (lstatOrNull(tombstonePath(root, id)) !== null) {
    throw new ValidationError(`entry is already deleted: ${id}`);
  }
  return record;
}

/**
 * Active deletion marker: liveness/phase hint, never commit evidence.
 *
 * The journal is the phase authority. A marker may legally lag the journal;
 * it must never be ahead. This module only parses and persists the frozen
 * marker object; recovery decisions belong to Stage 1b-4.
 */

import { basename, dirname } from 'node:path';
import { lstatOrNull, readFileVerified, syncDirectory, writeFileAtomic } from '../core/fs-safe.ts';
import { JournalCorruptError } from '../core/errors.ts';
import { assertAgentId } from '../core/access-policy.ts';
import { findDuplicateJsonKey, isCanonicalUtc, isRecord } from '../backup/json.ts';
import type { FsOpsV1b } from '../core/fsops.ts';
import type { LocalMemoryStore } from './local-store.ts';
import type { DeletionPhase } from './deletion-journal-v2.ts';

export const ACTIVE_MARKER_MAX_BYTES = 16 * 1024;

export interface DeletionMarker {
  format: 'agentmemory-deletion-active';
  format_version: 1;
  agent_id: string;
  txid: string;
  phase: DeletionPhase;
  nonce: string;
  updated_at: string;
}

const FIELDS = new Set([
  'format',
  'format_version',
  'agent_id',
  'txid',
  'phase',
  'nonce',
  'updated_at',
]);
const TXID_RE = /^del-[a-z0-9]+-[0-9a-f]{8}$/;
const NONCE_RE = /^[0-9a-f]{16}$/;
const PHASES = new Set<DeletionPhase>([
  'prepared',
  'quarantined',
  'index_committed',
  'cleanup_pending',
]);

function fail(message: string): never {
  throw new JournalCorruptError(message);
}

export function parseDeletionMarker(text: string, expectedAgentId: string): DeletionMarker {
  if (text.length > ACTIVE_MARKER_MAX_BYTES) fail('active marker exceeds the size limit');
  const duplicate = findDuplicateJsonKey(text);
  if (duplicate !== null) fail(`active marker has a duplicate key: ${duplicate}`);
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch {
    fail('active marker is not valid JSON');
  }
  if (!isRecord(raw)) fail('active marker must be a JSON object');
  for (const key of Object.keys(raw)) {
    if (!FIELDS.has(key)) fail(`active marker has an unknown field: ${key}`);
  }
  for (const key of FIELDS) {
    if (!(key in raw)) fail(`active marker is missing field: ${key}`);
  }
  if (raw['format'] !== 'agentmemory-deletion-active') fail('active marker format is invalid');
  if (raw['format_version'] !== 1) fail('active marker format_version must be 1');
  if (typeof raw['agent_id'] !== 'string') fail('active marker agent_id must be a string');
  if (raw['agent_id'] !== expectedAgentId) fail('active marker agent_id does not match the store');
  try {
    assertAgentId(raw['agent_id']);
  } catch {
    fail('active marker agent_id is invalid');
  }
  if (typeof raw['txid'] !== 'string' || !TXID_RE.test(raw['txid'])) fail('active marker txid is invalid');
  if (typeof raw['phase'] !== 'string' || !PHASES.has(raw['phase'] as DeletionPhase)) {
    fail('active marker phase is invalid');
  }
  if (typeof raw['nonce'] !== 'string' || !NONCE_RE.test(raw['nonce'])) fail('active marker nonce is invalid');
  if (!isCanonicalUtc(raw['updated_at'])) fail('active marker updated_at must be canonical UTC');
  return {
    format: 'agentmemory-deletion-active',
    format_version: 1,
    agent_id: raw['agent_id'],
    txid: raw['txid'],
    phase: raw['phase'] as DeletionPhase,
    nonce: raw['nonce'],
    updated_at: raw['updated_at'] as string,
  };
}

export function serializeDeletionMarker(marker: DeletionMarker): string {
  return `${JSON.stringify(marker, null, 2)}\n`;
}

export function readDeletionMarker(
  path: string,
  expectedAgentId: string,
  ops: FsOpsV1b,
): DeletionMarker | null {
  if (lstatOrNull(path, ops) === null) return null;
  let text: string;
  try {
    text = readFileVerified(path, 'active deletion marker', ops).toString('utf8');
  } catch (error) {
    throw new JournalCorruptError(
      'the active deletion marker exists but cannot be read safely',
      [error instanceof Error ? error.message : String(error)],
    );
  }
  return parseDeletionMarker(text, expectedAgentId);
}

export function writeDeletionMarker(
  store: LocalMemoryStore,
  path: string,
  marker: DeletionMarker,
): void {
  writeFileAtomic(dirname(path), basename(path), serializeDeletionMarker(marker), store.fsOps);
  syncDirectory(store.fsOps, dirname(path));
  const readback = readDeletionMarker(path, marker.agent_id, store.fsOps);
  if (readback === null || JSON.stringify(readback) !== JSON.stringify(marker)) {
    throw new JournalCorruptError('active marker readback does not match the written object');
  }
}

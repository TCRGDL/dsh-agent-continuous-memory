/**
 * Manifest schema and archive verification for backup / export packages.
 *
 * Verification is intentionally narrow: only the stored-ZIP subset this project
 * writes is accepted, the manifest must describe every payload byte exactly, and
 * a manifest may never claim complete deletion history (1a has no tombstones).
 */

import { sha256 } from '../core/hash.ts';
import { assertAgentId, assertMemoryId, parsePolicyText } from '../core/access-policy.ts';
import { ARCHIVE_LIMITS, readStoredZip } from './archive.ts';
import type { ArchiveLimits, ArchiveReadResult } from './archive.ts';

export type ArchiveKind = 'agentmemory-backup' | 'agentmemory-export';

export interface ArchiveFileRecord {
  path: string;
  bytes: number;
  sha256: string;
  role?: string;
}

export interface DeletionLedger {
  status: 'unavailable_in_1a';
  complete: false;
  tombstone_count: 0;
}

export interface BackupManifest {
  format: 'agentmemory-backup';
  format_version: 1;
  created_at: string;
  snapshot_scope: 'memory_root';
  snapshot_mode: 'exclusive_root_lock';
  agents: Array<{
    agent_id: string;
    memory_count: number;
    legacy_count: number;
    v1_count: number;
  }>;
  files: ArchiveFileRecord[];
  indexes: 'omitted_rebuild_on_restore';
  runtime_lock: 'omitted';
  policy: { included: boolean; restore_requires_explicit_opt_in: true };
  deletion_ledger: DeletionLedger;
  attachments: 'not_supported_in_1a';
}

export interface ExportManifest {
  format: 'agentmemory-export';
  format_version: 1;
  created_at: string;
  source_agent_id: string;
  snapshot_mode: 'optimistic_double_scan';
  memory_count: number;
  legacy_count: number;
  v1_count: number;
  status_counts: Record<string, number>;
  files: ArchiveFileRecord[];
  deletion_ledger: DeletionLedger;
  attachments: 'not_supported_in_1a';
  relationships: 'not_supported_in_1a';
  policy: 'not_exported';
}

export type ArchiveManifest = BackupManifest | ExportManifest;

export interface VerifyReport {
  valid: boolean;
  kind: ArchiveKind;
  errors: string[];
  entries: string[];
  manifest?: ArchiveManifest;
}

const HEX_SHA256 = /^[0-9a-f]{64}$/;
const STATUSES = ['active', 'superseded', 'archived'] as const;

function isCanonicalUtc(value: unknown): boolean {
  if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/.test(value)) {
    return false;
  }
  const date = new Date(value);
  return !Number.isNaN(date.getTime()) && date.toISOString() === value;
}

function nonNegativeInt(value: unknown, label: string, errors: string[]): number | null {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 0) {
    errors.push(`${label} must be a non-negative safe integer`);
    return null;
  }
  return value;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function validAgentId(value: unknown, label: string, errors: string[]): string | null {
  if (typeof value !== 'string' || value === '') {
    errors.push(`${label} must be a non-empty string`);
    return null;
  }
  try {
    assertAgentId(value);
    return value;
  } catch (error) {
    errors.push(`${label} is not a valid agent id (${error instanceof Error ? error.message : error})`);
    return null;
  }
}

/**
 * JSON.parse keeps the last duplicate key silently. A manifest is a security
 * boundary, so reject duplicates instead of letting two readers disagree.
 */
export function findDuplicateJsonKey(text: string): string | null {
  const containers: Array<{ object: boolean; keys: Set<string> }> = [];
  let i = 0;

  const skipWhitespace = (): void => {
    while (i < text.length && /\s/.test(text[i]!)) i += 1;
  };

  while (i < text.length) {
    const char = text[i]!;
    if (char === '"') {
      const start = i;
      i += 1;
      while (i < text.length) {
        if (text[i] === '\\') i += 2;
        else if (text[i] === '"') {
          i += 1;
          break;
        } else i += 1;
      }
      const raw = text.slice(start, i);
      let decoded: string;
      try {
        decoded = JSON.parse(raw) as string;
      } catch {
        continue;
      }
      skipWhitespace();
      if (text[i] === ':') {
        const top = containers[containers.length - 1];
        if (top && top.object) {
          if (top.keys.has(decoded)) return decoded;
          top.keys.add(decoded);
        }
      }
      continue;
    }
    if (char === '{') containers.push({ object: true, keys: new Set() });
    else if (char === '[') containers.push({ object: false, keys: new Set() });
    else if (char === '}' || char === ']') containers.pop();
    i += 1;
  }
  return null;
}

export function parseArchiveManifest(
  text: string,
  kind: ArchiveKind,
): { manifest?: ArchiveManifest; errors: string[] } {
  const errors: string[] = [];

  const duplicate = findDuplicateJsonKey(text);
  if (duplicate !== null) return { errors: [`manifest.json has a duplicate key: ${duplicate}`] };

  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch {
    return { errors: ['manifest.json is not valid JSON'] };
  }
  if (!isRecord(raw)) return { errors: ['manifest.json must be an object'] };

  if (raw['format'] !== kind) errors.push(`manifest.format must be "${kind}"`);
  if (raw['format_version'] !== 1) errors.push('manifest.format_version must be 1');
  if (!isCanonicalUtc(raw['created_at'])) {
    errors.push('manifest.created_at must be a canonical UTC timestamp (YYYY-MM-DDTHH:mm:ss.sssZ)');
  }
  isLedger(raw['deletion_ledger'], errors);
  const files = parseFiles(raw['files'], errors);

  if (kind === 'agentmemory-backup') {
    if (raw['snapshot_scope'] !== 'memory_root') {
      errors.push('manifest.snapshot_scope must be "memory_root"');
    }
    if (raw['snapshot_mode'] !== 'exclusive_root_lock') {
      errors.push('manifest.snapshot_mode must be "exclusive_root_lock"');
    }
    if (raw['indexes'] !== 'omitted_rebuild_on_restore') {
      errors.push('manifest.indexes must be "omitted_rebuild_on_restore"');
    }
    if (raw['runtime_lock'] !== 'omitted') errors.push('manifest.runtime_lock must be "omitted"');
    if (raw['attachments'] !== 'not_supported_in_1a') {
      errors.push('manifest.attachments must be "not_supported_in_1a"');
    }
    if (!isRecord(raw['policy'])) {
      errors.push('manifest.policy must be an object');
    } else {
      if (typeof raw['policy']['included'] !== 'boolean') {
        errors.push('manifest.policy.included must be a boolean');
      }
      if (raw['policy']['restore_requires_explicit_opt_in'] !== true) {
        errors.push('manifest.policy.restore_requires_explicit_opt_in must be true');
      }
    }
    parseBackupAgents(raw['agents'], errors);
  } else {
    if (raw['snapshot_mode'] !== 'optimistic_double_scan') {
      errors.push('manifest.snapshot_mode must be "optimistic_double_scan"');
    }
    validAgentId(raw['source_agent_id'], 'manifest.source_agent_id', errors);
    if (raw['policy'] !== 'not_exported') errors.push('manifest.policy must be "not_exported"');
    if (raw['attachments'] !== 'not_supported_in_1a') {
      errors.push('manifest.attachments must be "not_supported_in_1a"');
    }
    if (raw['relationships'] !== 'not_supported_in_1a') {
      errors.push('manifest.relationships must be "not_supported_in_1a"');
    }
    parseExportCounts(raw, errors);
  }

  return errors.length === 0 ? { manifest: raw as unknown as ArchiveManifest, errors } : { errors };
}

function isLedger(value: unknown, errors: string[]): void {
  if (!isRecord(value)) {
    errors.push('manifest.deletion_ledger is missing');
    return;
  }
  if (value['status'] !== 'unavailable_in_1a') {
    errors.push('manifest.deletion_ledger.status must be "unavailable_in_1a" in this stage');
  }
  if (value['complete'] !== false) {
    errors.push('manifest.deletion_ledger.complete must be false; deletion history is not available');
  }
  if (value['tombstone_count'] !== 0) {
    errors.push('manifest.deletion_ledger.tombstone_count must be 0');
  }
}

function parseFiles(value: unknown, errors: string[]): ArchiveFileRecord[] {
  if (!Array.isArray(value)) {
    errors.push('manifest.files must be an array');
    return [];
  }
  if (value.length === 0) errors.push('manifest.files must not be empty');
  const files: ArchiveFileRecord[] = [];
  const seen = new Set<string>();
  value.forEach((entry, index) => {
    if (!isRecord(entry)) {
      errors.push(`manifest.files[${index}] is not an object`);
      return;
    }
    const path = entry['path'];
    const bytes = entry['bytes'];
    const digest = entry['sha256'];
    if (typeof path !== 'string' || path === '') {
      errors.push(`manifest.files[${index}].path is invalid`);
      return;
    }
    if (path === 'manifest.json') errors.push('manifest.files must not list manifest.json itself');
    if (seen.has(path)) errors.push(`manifest.files has a duplicate path: ${path}`);
    seen.add(path);
    nonNegativeInt(bytes, `manifest.files[${index}].bytes`, errors);
    if (typeof digest !== 'string' || !HEX_SHA256.test(digest)) {
      errors.push(`manifest.files[${index}].sha256 is invalid`);
    }
    files.push({ path, bytes: bytes as number, sha256: digest as string });
  });
  return files;
}

function parseBackupAgents(value: unknown, errors: string[]): void {
  if (!Array.isArray(value)) {
    errors.push('manifest.agents must be an array');
    return;
  }

  const seen = new Set<string>();
  value.forEach((entry, index) => {
    const label = `manifest.agents[${index}]`;
    if (!isRecord(entry)) {
      errors.push(`${label} must be an object`);
      return;
    }
    const agentId = validAgentId(entry['agent_id'], `${label}.agent_id`, errors);
    if (agentId !== null) {
      if (seen.has(agentId)) errors.push(`manifest.agents has a duplicate agent_id: ${agentId}`);
      seen.add(agentId);
    }
    const memory = nonNegativeInt(entry['memory_count'], `${label}.memory_count`, errors);
    const legacy = nonNegativeInt(entry['legacy_count'], `${label}.legacy_count`, errors);
    const v1 = nonNegativeInt(entry['v1_count'], `${label}.v1_count`, errors);
    if (memory !== null && legacy !== null && v1 !== null && memory !== legacy + v1) {
      errors.push(`${label}.memory_count must equal legacy_count + v1_count`);
    }
  });
}

function parseExportCounts(raw: Record<string, unknown>, errors: string[]): void {
  const memory = nonNegativeInt(raw['memory_count'], 'manifest.memory_count', errors);
  const legacy = nonNegativeInt(raw['legacy_count'], 'manifest.legacy_count', errors);
  const v1 = nonNegativeInt(raw['v1_count'], 'manifest.v1_count', errors);
  if (memory !== null && legacy !== null && v1 !== null && memory !== legacy + v1) {
    errors.push('manifest.memory_count must equal legacy_count + v1_count');
  }

  if (!isRecord(raw['status_counts'])) {
    errors.push('manifest.status_counts must be an object');
    return;
  }
  const counts = raw['status_counts'];
  let total = 0;
  for (const [status, value] of Object.entries(counts)) {
    if (!(STATUSES as readonly string[]).includes(status)) {
      errors.push(`manifest.status_counts has an unsupported status: ${status}`);
      continue;
    }
    const count = nonNegativeInt(value, `manifest.status_counts.${status}`, errors);
    if (count !== null) total += count;
  }
  for (const status of STATUSES) {
    if (!(status in counts)) errors.push(`manifest.status_counts.${status} is missing`);
  }
  if (memory !== null && total !== memory) {
    errors.push('manifest.status_counts total must equal memory_count');
  }
}

interface PayloadCheck {
  entries: ArchiveReadResult['entries'];
  files: ArchiveFileRecord[];
  errors: string[];
}

const AGENT_FILE = /^(identity|current)\.md$/;

function checkRequiredPayload(
  kind: ArchiveKind,
  payload: PayloadCheck,
  manifest: ArchiveManifest,
): void {
  const names = new Set(payload.entries.map((entry) => entry.name));
  const require = (name: string): void => {
    if (!names.has(name)) payload.errors.push(`archive is missing required payload: ${name}`);
  };

  if (kind === 'agentmemory-export') {
    require('memories.jsonl');
    require('tombstones.jsonl');
    for (const entry of payload.entries) {
      if (entry.name !== 'memories.jsonl' && entry.name !== 'tombstones.jsonl') {
        payload.errors.push(`unexpected payload entry in export: ${entry.name}`);
      }
    }
    const tombstones = payload.entries.find((entry) => entry.name === 'tombstones.jsonl');
    if (tombstones && tombstones.data.length !== 0) {
      payload.errors.push('tombstones.jsonl must be empty in 1a; deletion history is unavailable');
    }
    return;
  }

  const backup = manifest as BackupManifest;
  const declared = new Map(backup.agents.map((agent) => [agent.agent_id, agent]));
  const cards = new Map<string, number>();
  let policySeen = false;

  for (const entry of payload.entries) {
    const name = entry.name;
    if (name === 'snapshot/tombstones.jsonl') {
      if (entry.data.length !== 0) {
        payload.errors.push('snapshot/tombstones.jsonl must be empty in 1a; deletion history is unavailable');
      }
      continue;
    }
    if (name === 'snapshot/policy/policy.json') {
      policySeen = true;
      try {
        parsePolicyText(entry.data.toString('utf8'));
      } catch (error) {
        payload.errors.push(
          `snapshot/policy/policy.json is not a valid policy file: ` +
            `${error instanceof Error ? error.message : String(error)}`,
        );
      }
      continue;
    }

    const match = /^snapshot\/agents\/([^/]+)\/(?:identity\.md|current\.md|memories\/([^/]+)\.md)$/.exec(
      name,
    );
    if (!match) {
      payload.errors.push(`backup payload path is not in the allowlist: ${name}`);
      continue;
    }
    const agentId = match[1]!;
    try {
      assertAgentId(agentId);
    } catch (error) {
      payload.errors.push(
        `backup payload has an invalid agent id ${JSON.stringify(agentId)}: ` +
          `${error instanceof Error ? error.message : String(error)}`,
      );
      continue;
    }
    if (!declared.has(agentId)) {
      payload.errors.push(`backup payload has an agent not declared in the manifest: ${agentId}`);
    }
    const memoryId = match[2];
    if (memoryId !== undefined) {
      try {
        assertMemoryId(memoryId);
      } catch (error) {
        payload.errors.push(
          `backup payload has an invalid memory id ${JSON.stringify(memoryId)}: ` +
            `${error instanceof Error ? error.message : String(error)}`,
        );
      }
      cards.set(agentId, (cards.get(agentId) ?? 0) + 1);
    }
  }

  require('snapshot/tombstones.jsonl');
  if (backup.policy.included && !policySeen) {
    payload.errors.push('manifest.policy.included is true but snapshot/policy/policy.json is missing');
  }
  if (!backup.policy.included && policySeen) {
    payload.errors.push('snapshot/policy/policy.json exists but manifest.policy.included is false');
  }

  for (const agent of backup.agents) {
    const actual = cards.get(agent.agent_id) ?? 0;
    if (actual !== agent.memory_count) {
      payload.errors.push(
        `manifest agent ${agent.agent_id} declares memory_count ${agent.memory_count} ` +
          `but the archive contains ${actual} card(s)`,
      );
    }
  }
}

export function verifyArchive(
  buffer: Buffer,
  kind: ArchiveKind,
  limits: ArchiveLimits = ARCHIVE_LIMITS,
): VerifyReport {
  const errors: string[] = [];
  let archive: ArchiveReadResult;
  try {
    archive = readStoredZip(buffer, limits);
  } catch (error) {
    return {
      valid: false,
      kind,
      errors: [error instanceof Error ? error.message : String(error)],
      entries: [],
    };
  }

  const entries = archive.entries;
  const names = entries.map((entry) => entry.name);
  const manifestEntry = entries.find((entry) => entry.name === 'manifest.json');
  if (!manifestEntry) {
    return { valid: false, kind, errors: ['archive has no manifest.json'], entries: names };
  }

  let text: string;
  try {
    text = new TextDecoder('utf-8', { fatal: true }).decode(manifestEntry.data);
  } catch {
    return { valid: false, kind, errors: ['manifest.json is not valid UTF-8'], entries: names };
  }

  const parsed = parseArchiveManifest(text, kind);
  errors.push(...parsed.errors);
  if (!parsed.manifest) return { valid: false, kind, errors, entries: names };

  const payload = entries.filter((entry) => entry.name !== 'manifest.json');
  const byName = new Map(payload.map((entry) => [entry.name, entry]));
  const claimed = new Set<string>();

  for (const file of parsed.manifest.files) {
    const entry = byName.get(file.path);
    if (!entry) {
      errors.push(`manifest lists a missing payload file: ${file.path}`);
      continue;
    }
    claimed.add(file.path);
    if (entry.data.length !== file.bytes) errors.push(`payload size mismatch for ${file.path}`);
    if (sha256(entry.data) !== file.sha256) errors.push(`payload sha256 mismatch for ${file.path}`);
  }
  for (const entry of payload) {
    if (!claimed.has(entry.name)) errors.push(`payload file not listed in manifest: ${entry.name}`);
  }

  checkRequiredPayload(kind, { entries: payload, files: parsed.manifest.files, errors }, parsed.manifest);

  return {
    valid: errors.length === 0,
    kind,
    errors,
    entries: names,
    manifest: parsed.manifest,
  };
}

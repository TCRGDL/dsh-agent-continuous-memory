/**
 * Manifest schema and archive verification for backup / export packages.
 *
 * Verification is intentionally narrow: it accepts only the stored-ZIP subset
 * this project writes, requires a manifest whose per-file byte length and
 * SHA-256 match the payload exactly, and refuses manifests that pretend the
 * deletion ledger is complete (1a has no tombstones yet).
 */

import { sha256 } from '../core/hash.ts';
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

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isLedger(value: unknown, errors: string[]): value is DeletionLedger {
  if (!isRecord(value)) {
    errors.push('manifest.deletion_ledger is missing');
    return false;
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
  return true;
}

function parseFiles(value: unknown, errors: string[]): ArchiveFileRecord[] {
  if (!Array.isArray(value)) {
    errors.push('manifest.files must be an array');
    return [];
  }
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
    if (path === 'manifest.json') {
      errors.push('manifest.files must not list manifest.json itself');
    }
    if (seen.has(path)) errors.push(`manifest.files has a duplicate path: ${path}`);
    seen.add(path);
    if (typeof bytes !== 'number' || !Number.isInteger(bytes) || bytes < 0) {
      errors.push(`manifest.files[${index}].bytes is invalid`);
    }
    if (typeof digest !== 'string' || !HEX_SHA256.test(digest)) {
      errors.push(`manifest.files[${index}].sha256 is invalid`);
    }
    files.push({ path, bytes: bytes as number, sha256: digest as string });
  });
  return files;
}

export function parseArchiveManifest(text: string, kind: ArchiveKind): {
  manifest?: ArchiveManifest;
  errors: string[];
} {
  const errors: string[] = [];
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch {
    return { errors: ['manifest.json is not valid JSON'] };
  }
  if (!isRecord(raw)) return { errors: ['manifest.json must be an object'] };
  if (raw['format'] !== kind) {
    errors.push(`manifest.format must be "${kind}"`);
  }
  if (raw['format_version'] !== 1) errors.push('manifest.format_version must be 1');
  if (typeof raw['created_at'] !== 'string' || Number.isNaN(Date.parse(raw['created_at']))) {
    errors.push('manifest.created_at must be an ISO timestamp');
  }
  isLedger(raw['deletion_ledger'], errors);
  parseFiles(raw['files'], errors);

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
    if (!isRecord(raw['policy']) || raw['policy']['restore_requires_explicit_opt_in'] !== true) {
      errors.push('manifest.policy.restore_requires_explicit_opt_in must be true');
    }
    if (!Array.isArray(raw['agents'])) errors.push('manifest.agents must be an array');
  } else {
    if (raw['snapshot_mode'] !== 'optimistic_double_scan') {
      errors.push('manifest.snapshot_mode must be "optimistic_double_scan"');
    }
    if (typeof raw['source_agent_id'] !== 'string' || raw['source_agent_id'] === '') {
      errors.push('manifest.source_agent_id must be a non-empty string');
    }
    if (raw['policy'] !== 'not_exported') errors.push('manifest.policy must be "not_exported"');
    if (raw['attachments'] !== 'not_supported_in_1a') {
      errors.push('manifest.attachments must be "not_supported_in_1a"');
    }
    if (raw['relationships'] !== 'not_supported_in_1a') {
      errors.push('manifest.relationships must be "not_supported_in_1a"');
    }
  }

  return errors.length === 0 ? { manifest: raw as unknown as ArchiveManifest, errors } : { errors };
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
    return { valid: false, kind, errors: [error instanceof Error ? error.message : String(error)], entries: [] };
  }

  const entries = archive.entries;
  const names = entries.map((entry) => entry.name);
  const manifestEntry = entries.find((entry) => entry.name === 'manifest.json');
  if (!manifestEntry) {
    return { valid: false, kind, errors: ['archive has no manifest.json'], entries: names };
  }

  const parsed = parseArchiveManifest(manifestEntry.data.toString('utf8'), kind);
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
    if (entry.data.length !== file.bytes) {
      errors.push(`payload size mismatch for ${file.path}`);
    }
    if (sha256(entry.data) !== file.sha256) {
      errors.push(`payload sha256 mismatch for ${file.path}`);
    }
  }
  for (const entry of payload) {
    if (!claimed.has(entry.name)) errors.push(`payload file not listed in manifest: ${entry.name}`);
  }

  return { valid: errors.length === 0, kind, errors, entries: names, manifest: parsed.manifest };
}

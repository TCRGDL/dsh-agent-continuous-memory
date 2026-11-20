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
import { findDuplicateJsonKey, isCanonicalUtc, isRecord } from './json.ts';
import { parseWorkspace, parseWorkspaceRegistry } from './workspace.ts';
import { parseStoredCard } from '../storage/frontmatter.ts';
import { parseTombstoneLedger, TombstoneLedgerError } from '../storage/tombstone-ledger.ts';
import type { TombstoneLedger } from '../storage/tombstone-ledger.ts';
import type { WorkspaceSummary } from './workspace.ts';

export type ArchiveKind = 'agentmemory-backup' | 'agentmemory-export';

export interface ArchiveFileRecord {
  path: string;
  bytes: number;
  sha256: string;
  role?: string;
}

export interface DeletionLedgerV1 {
  status: 'unavailable_in_1a';
  complete: false;
  tombstone_count: 0;
}

export interface DeletionLedgerV3 {
  status: 'included';
  complete: true;
  tombstone_count: number;
  path: 'snapshot/tombstones.jsonl' | 'tombstones.jsonl';
  bytes: number;
  sha256: string;
  ledger_durability: 'dir_sync' | 'file_fsync_only';
}

export type DeletionLedger = DeletionLedgerV1 | DeletionLedgerV3;

export interface BackupManifest {
  format: 'agentmemory-backup';
  format_version: 1 | 2 | 3;
  created_at: string;
  snapshot_scope: 'memory_root';
  snapshot_mode: 'exclusive_root_lock';
  agents: Array<{
    agent_id: string;
    memory_count: number;
    legacy_count: number;
    v1_count: number;
    v2_count?: number;
    status_counts?: Record<string, number>;
    workspace?: WorkspaceSummary;
  }>;
  files: ArchiveFileRecord[];
  indexes: 'omitted_rebuild_on_restore';
  runtime_lock: 'omitted';
  policy: { included: boolean; restore_requires_explicit_opt_in: true };
  deletion_ledger: DeletionLedger;
  attachments: 'not_supported_in_1a';
  workspace_registry?: 'present' | 'absent';
}

export interface ExportManifest {
  format: 'agentmemory-export';
  format_version: 1 | 2 | 3;
  created_at: string;
  source_agent_id: string;
  snapshot_mode: 'optimistic_double_scan';
  memory_count: number;
  legacy_count: number;
  v1_count: number;
  v2_count?: number;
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

function nonNegativeInt(value: unknown, label: string, errors: string[]): number | null {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 0) {
    errors.push(`${label} must be a non-negative safe integer`);
    return null;
  }
  return value;
}

export { findDuplicateJsonKey } from './json.ts';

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
  const version = raw['format_version'];
  if (version !== 1 && version !== 2 && version !== 3) {
    errors.push('manifest.format_version must be 1, 2 or 3');
  }
  if (!isCanonicalUtc(raw['created_at'])) {
    errors.push('manifest.created_at must be a canonical UTC timestamp (YYYY-MM-DDTHH:mm:ss.sssZ)');
  }
  if (version === 3) parseLedgerV3(raw['deletion_ledger'], errors);
  else isLedger(raw['deletion_ledger'], errors);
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
    if (version === 2) parseBackupV2(raw, errors);
    else if (version === 3) parseBackupV3(raw, errors);
    else parseBackupAgents(raw['agents'], errors);
  } else {
    if (version !== 1 && version !== 2 && version !== 3) {
      errors.push('export manifest.format_version must be 1, 2 or 3');
    }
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
    if (version === 2 || version === 3) {
      assertExportV2ManifestKeys(raw, errors);
      parseExportCountsV2(raw, errors);
    } else {
      parseExportCounts(raw, errors);
    }
  }

  return errors.length === 0 ? { manifest: raw as unknown as ArchiveManifest, errors } : { errors };
}

const BACKUP_V2_KEYS = [
  'format',
  'format_version',
  'created_at',
  'snapshot_scope',
  'snapshot_mode',
  'agents',
  'files',
  'indexes',
  'runtime_lock',
  'policy',
  'deletion_ledger',
  'attachments',
  'workspace_registry',
] as const;


function parseLedgerV3(value: unknown, errors: string[]): void {
  if (!isRecord(value)) {
    errors.push('manifest.deletion_ledger is missing');
    return;
  }
  const allowed = new Set([
    'status',
    'complete',
    'tombstone_count',
    'path',
    'bytes',
    'sha256',
    'ledger_durability',
  ]);
  for (const key of Object.keys(value)) {
    if (!allowed.has(key)) errors.push(`manifest.deletion_ledger has an unknown field: ${key}`);
  }
  if (value['status'] !== 'included') errors.push('manifest.deletion_ledger.status must be "included"');
  if (value['complete'] !== true) errors.push('manifest.deletion_ledger.complete must be true');
  nonNegativeInt(value['tombstone_count'], 'manifest.deletion_ledger.tombstone_count', errors);
  nonNegativeInt(value['bytes'], 'manifest.deletion_ledger.bytes', errors);
  if (value['path'] !== 'snapshot/tombstones.jsonl' && value['path'] !== 'tombstones.jsonl') {
    errors.push('manifest.deletion_ledger.path is invalid');
  }
  if (typeof value['sha256'] !== 'string' || !HEX_SHA256.test(value['sha256'])) {
    errors.push('manifest.deletion_ledger.sha256 is invalid');
  }
  if (value['ledger_durability'] !== 'dir_sync' && value['ledger_durability'] !== 'file_fsync_only') {
    errors.push('manifest.deletion_ledger.ledger_durability is invalid');
  }
}

function parseBackupV3(raw: Record<string, unknown>, errors: string[]): void {
  parseBackupV2(raw, errors);
}

function parseBackupV2(raw: Record<string, unknown>, errors: string[]): void {
  const allowed = new Set(BACKUP_V2_KEYS);
  for (const key of Object.keys(raw)) {
    if (!allowed.has(key as (typeof BACKUP_V2_KEYS)[number])) {
      errors.push(`manifest has an unknown field: ${key}`);
    }
  }
  if (raw['workspace_registry'] !== 'present' && raw['workspace_registry'] !== 'absent') {
    errors.push('manifest.workspace_registry must be "present" or "absent"');
  }
  parseBackupAgentsV2(raw['agents'], errors);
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
  const allowed = new Set(['status', 'complete', 'tombstone_count']);
  for (const key of Object.keys(value)) {
    if (!allowed.has(key)) errors.push(`manifest.deletion_ledger has an unknown v1/v2 field: ${key}`);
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

function parseBackupAgentsV2(value: unknown, errors: string[]): void {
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
    const allowed = new Set([
      'agent_id',
      'memory_count',
      'legacy_count',
      'v1_count',
      'v2_count',
      'status_counts',
      'workspace',
    ]);
    for (const key of Object.keys(entry)) {
      if (!allowed.has(key)) errors.push(`${label} has an unknown field: ${key}`);
    }

    const agentId = validAgentId(entry['agent_id'], `${label}.agent_id`, errors);
    if (agentId !== null) {
      if (seen.has(agentId)) errors.push(`manifest.agents has a duplicate agent_id: ${agentId}`);
      seen.add(agentId);
    }
    const memory = nonNegativeInt(entry['memory_count'], `${label}.memory_count`, errors);
    const legacy = nonNegativeInt(entry['legacy_count'], `${label}.legacy_count`, errors);
    const v1 = nonNegativeInt(entry['v1_count'], `${label}.v1_count`, errors);
    const v2 = nonNegativeInt(entry['v2_count'], `${label}.v2_count`, errors);
    if (memory !== null && legacy !== null && v1 !== null && v2 !== null && memory !== legacy + v1 + v2) {
      errors.push(`${label}.memory_count must equal legacy_count + v1_count + v2_count`);
    }
    const statusTotal = parseStatusCounts(entry['status_counts'], `${label}.status_counts`, errors);
    if (memory !== null && statusTotal !== null && statusTotal !== memory) {
      errors.push(`${label}.status_counts total must equal memory_count`);
    }

    const workspace = entry['workspace'];
    if (!isRecord(workspace)) {
      errors.push(`${label}.workspace must be an object`);
      return;
    }
    const workspaceKeys = new Set([
      'state',
      'present',
      'format_version',
      'template_version',
      'main_persona_id',
      'persona_count',
    ]);
    for (const key of Object.keys(workspace)) {
      if (!workspaceKeys.has(key)) errors.push(`${label}.workspace has an unknown field: ${key}`);
    }
    const state = workspace['state'];
    if (state !== 'initialized' && state !== 'uninitialized' && state !== 'pre_workspace_root') {
      errors.push(`${label}.workspace.state is not a valid backup state`);
      return;
    }
    const present = workspace['present'];
    const formatVersion = workspace['format_version'];
    const templateVersion = workspace['template_version'];
    const mainPersona = workspace['main_persona_id'];
    const personaCount = workspace['persona_count'];

    if (present !== (state === 'initialized')) {
      errors.push(`${label}.workspace.present must match its state`);
    }
    if (!present && v2 !== null && v2 > 0) {
      errors.push(`${label}.v2_count must be 0 when the agent is not initialized`);
    }
    if (state === 'initialized') {
      if (formatVersion !== 1) errors.push(`${label}.workspace.format_version must be 1`);
      if (
        typeof templateVersion !== 'number' ||
        !Number.isSafeInteger(templateVersion) ||
        templateVersion < 1 ||
        templateVersion > 1_000_000
      ) {
        errors.push(`${label}.workspace.template_version must be a positive integer`);
      }
      if (mainPersona !== 'main') errors.push(`${label}.workspace.main_persona_id must be "main"`);
      if (
        typeof personaCount !== 'number' ||
        !Number.isSafeInteger(personaCount) ||
        personaCount < 1 ||
        personaCount > 64
      ) {
        errors.push(`${label}.workspace.persona_count must be between 1 and 64`);
      }
    } else {
      if (formatVersion !== null) errors.push(`${label}.workspace.format_version must be null`);
      if (templateVersion !== null) errors.push(`${label}.workspace.template_version must be null`);
      if (mainPersona !== null) errors.push(`${label}.workspace.main_persona_id must be null`);
      if (personaCount !== 0) errors.push(`${label}.workspace.persona_count must be 0`);
    }
  });
}

function parseStatusCounts(value: unknown, label: string, errors: string[]): number | null {
  if (!isRecord(value)) {
    errors.push(`${label} must be an object`);
    return null;
  }
  let total = 0;
  for (const [status, count] of Object.entries(value)) {
    if (!(STATUSES as readonly string[]).includes(status)) {
      errors.push(`${label} has an unsupported status: ${status}`);
      continue;
    }
    const parsed = nonNegativeInt(count, `${label}.${status}`, errors);
    if (parsed !== null) total += parsed;
  }
  for (const status of STATUSES) {
    if (!(status in value)) errors.push(`${label}.${status} is missing`);
  }
  return total;
}

const EXPORT_V2_MANIFEST_KEYS = new Set([
  'format',
  'format_version',
  'created_at',
  'source_agent_id',
  'snapshot_mode',
  'memory_count',
  'legacy_count',
  'v1_count',
  'v2_count',
  'status_counts',
  'files',
  'deletion_ledger',
  'attachments',
  'relationships',
  'policy',
]);

function assertExportV2ManifestKeys(raw: Record<string, unknown>, errors: string[]): void {
  for (const key of Object.keys(raw)) {
    if (!EXPORT_V2_MANIFEST_KEYS.has(key)) {
      errors.push(`manifest has an unknown field: ${key}`);
    }
  }
}

function parseExportCountsV2(raw: Record<string, unknown>, errors: string[]): void {
  const memory = nonNegativeInt(raw['memory_count'], 'manifest.memory_count', errors);
  const legacy = nonNegativeInt(raw['legacy_count'], 'manifest.legacy_count', errors);
  const v1 = nonNegativeInt(raw['v1_count'], 'manifest.v1_count', errors);
  const v2 = nonNegativeInt(raw['v2_count'], 'manifest.v2_count', errors);
  if (
    memory !== null &&
    legacy !== null &&
    v1 !== null &&
    v2 !== null &&
    memory !== legacy + v1 + v2
  ) {
    errors.push('manifest.memory_count must equal legacy_count + v1_count + v2_count');
  }
  parseExportStatusCounts(raw, memory, errors);
}

function parseExportCounts(raw: Record<string, unknown>, errors: string[]): void {
  const memory = nonNegativeInt(raw['memory_count'], 'manifest.memory_count', errors);
  const legacy = nonNegativeInt(raw['legacy_count'], 'manifest.legacy_count', errors);
  const v1 = nonNegativeInt(raw['v1_count'], 'manifest.v1_count', errors);
  if (memory !== null && legacy !== null && v1 !== null && memory !== legacy + v1) {
    errors.push('manifest.memory_count must equal legacy_count + v1_count');
  }
  parseExportStatusCounts(raw, memory, errors);
}

function parseExportStatusCounts(
  raw: Record<string, unknown>,
  memory: number | null,
  errors: string[],
): void {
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

function checkBackupPayloadV2(payload: PayloadCheck, backup: BackupManifest, v3 = false): void {
  const declared = new Map(backup.agents.map((agent) => [agent.agent_id, agent]));
  const cards = new Map<string, number>();
  const cardFormats = new Map<string, { legacy: number; v1: number; v2: number }>();
  const workspaceFiles = new Map<string, Buffer>();
  let registryBytes: Buffer | null = null;
  let policySeen = false;

  for (const entry of payload.entries) {
    const name = entry.name;
    if (name === 'snapshot/tombstones.jsonl') {
      if (!v3 && entry.data.length !== 0) {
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
    if (name === 'snapshot/workspace-registry.json') {
      registryBytes = entry.data;
      continue;
    }

    const workspaceMatch = /^snapshot\/agents\/([^/]+)\/workspace\.json$/.exec(name);
    if (workspaceMatch) {
      const agentId = workspaceMatch[1]!;
      try {
        assertAgentId(agentId);
      } catch (error) {
        payload.errors.push(`backup payload has an invalid agent id for workspace: ${agentId}`);
        continue;
      }
      if (workspaceFiles.has(agentId)) {
        payload.errors.push(`backup payload has a duplicate workspace.json for ${agentId}`);
      }
      const declaredAgent = declared.get(agentId);
      if (declaredAgent === undefined) {
        payload.errors.push(`backup workspace payload belongs to an agent not declared in the manifest: ${agentId}`);
      } else if (declaredAgent.workspace?.present !== true) {
        payload.errors.push(`backup workspace payload exists for a non-initialized agent: ${agentId}`);
      }
      workspaceFiles.set(agentId, entry.data);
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
    } catch {
      payload.errors.push(`backup payload has an invalid agent id ${JSON.stringify(agentId)}`);
      continue;
    }
    if (!declared.has(agentId)) {
      payload.errors.push(`backup payload has an agent not declared in the manifest: ${agentId}`);
    }
    const memoryId = match[2];
    if (memoryId !== undefined) {
      try {
        assertMemoryId(memoryId);
      } catch {
        payload.errors.push(`backup payload has an invalid memory id ${JSON.stringify(memoryId)}`);
      }
      cards.set(agentId, (cards.get(agentId) ?? 0) + 1);
      const formats = cardFormats.get(agentId) ?? { legacy: 0, v1: 0, v2: 0 };
      try {
        const parsed = parseStoredCard(entry.data.toString('utf8'), name);
        if (parsed.meta.schemaVersion === 2) formats.v2 += 1;
        else if (parsed.meta.schemaVersion === 1) formats.v1 += 1;
        else formats.legacy += 1;
      } catch (error) {
        payload.errors.push(
          `backup card ${name} is not readable: ${error instanceof Error ? error.message : String(error)}`,
        );
      }
      cardFormats.set(agentId, formats);
    }
  }

  if (!payload.entries.some((entry) => entry.name === 'snapshot/tombstones.jsonl')) {
    payload.errors.push('archive is missing required payload: snapshot/tombstones.jsonl');
  }
  if (backup.policy.included && !policySeen) {
    payload.errors.push('manifest.policy.included is true but snapshot/policy/policy.json is missing');
  }
  if (!backup.policy.included && policySeen) {
    payload.errors.push('snapshot/policy/policy.json exists but manifest.policy.included is false');
  }

  let registry: ReturnType<typeof parseWorkspaceRegistry> | null = null;
  if (backup.workspace_registry === 'present') {
    if (registryBytes === null) {
      payload.errors.push('manifest.workspace_registry is present but the registry payload is missing');
    } else {
      try {
        registry = parseWorkspaceRegistry(registryBytes);
      } catch (error) {
        payload.errors.push(error instanceof Error ? error.message : String(error));
      }
    }
  } else if (registryBytes !== null) {
    payload.errors.push('workspace registry payload exists but manifest.workspace_registry is absent');
  }

  for (const agent of backup.agents) {
    if (agent.workspace?.state === 'pre_workspace_root' && backup.workspace_registry !== 'absent') {
      payload.errors.push(
        `agent ${agent.agent_id} is marked pre_workspace_root but a registry is present`,
      );
    }
    if (agent.workspace?.state === 'uninitialized' && backup.workspace_registry !== 'present') {
      payload.errors.push(
        `agent ${agent.agent_id} is marked uninitialized but no registry is present`,
      );
    }
  }

  for (const agent of backup.agents) {
    const workspace = agent.workspace;
    if (workspace === undefined) continue;
    const bytes = workspaceFiles.get(agent.agent_id);
    if (workspace.present) {
      if (bytes === undefined) {
        payload.errors.push(`archive is missing workspace.json for initialized agent ${agent.agent_id}`);
      } else {
        try {
          const parsed = parseWorkspace(bytes, agent.agent_id);
          if (workspace.persona_count !== parsed.personas.length) {
            payload.errors.push(`manifest persona_count for ${agent.agent_id} does not match workspace.json`);
          }
          if (workspace.template_version !== parsed.templateVersion) {
            payload.errors.push(`manifest template_version for ${agent.agent_id} does not match workspace.json`);
          }
          const entry = registry?.agents.get(agent.agent_id);
          if (registry === null) {
            payload.errors.push(
              `initialized agent ${agent.agent_id} requires workspace-registry.json, but the manifest says it is absent`,
            );
          } else if (entry === undefined) {
            payload.errors.push(`workspace registry is missing initialized agent ${agent.agent_id}`);
          } else {
            if (entry.workspaceSha256 !== sha256(bytes)) {
              payload.errors.push(`workspace registry hash does not match workspace.json for ${agent.agent_id}`);
            }
            if (entry.templateVersion !== parsed.templateVersion) {
              payload.errors.push(`workspace registry template_version does not match workspace.json for ${agent.agent_id}`);
            }
          }
        } catch (error) {
          payload.errors.push(
            `workspace.json for ${agent.agent_id} is invalid: ` +
              `${error instanceof Error ? error.message : String(error)}`,
          );
        }
      }
    } else if (bytes !== undefined) {
      payload.errors.push(`archive contains workspace.json for non-initialized agent ${agent.agent_id}`);
    }

    if (registry !== null && !workspace.present && registry.agents.has(agent.agent_id)) {
      payload.errors.push(`workspace registry lists uninitialized agent ${agent.agent_id}`);
    }

    const actual = cards.get(agent.agent_id) ?? 0;
    if (actual !== agent.memory_count) {
      payload.errors.push(
        `manifest agent ${agent.agent_id} declares memory_count ${agent.memory_count} ` +
          `but the archive contains ${actual} card(s)`,
      );
    }
    const formats = cardFormats.get(agent.agent_id) ?? { legacy: 0, v1: 0, v2: 0 };
    if (
      formats.legacy !== agent.legacy_count ||
      formats.v1 !== agent.v1_count ||
      formats.v2 !== (agent.v2_count ?? 0)
    ) {
      payload.errors.push(
        `manifest legacy/v1/v2 counts for ${agent.agent_id} do not match the archived cards`,
      );
    }
    if (formats.v2 > 0 && workspace?.present !== true) {
      payload.errors.push(`agent ${agent.agent_id} has v2 cards but no initialized workspace`);
    }
  }

  if (registry !== null) {
    for (const agentId of registry.agents.keys()) {
      const declaredAgent = declared.get(agentId);
      if (declaredAgent === undefined) {
        payload.errors.push(`workspace registry lists an agent not present in the manifest: ${agentId}`);
      } else if (declaredAgent.workspace?.present !== true) {
        payload.errors.push(`workspace registry lists uninitialized agent ${agentId}`);
      }
    }
  }
}

function checkExportJsonlV2(
  payload: PayloadCheck,
  manifest: ExportManifest,
): void {
  const file = payload.entries.find((entry) => entry.name === 'memories.jsonl');
  if (file === undefined) return;
  let text: string;
  try {
    text = new TextDecoder('utf-8', { fatal: true }).decode(file.data);
  } catch {
    payload.errors.push('memories.jsonl is not valid UTF-8');
    return;
  }

  const errors = payload.errors;
  if (text.startsWith('\uFEFF')) {
    errors.push('memories.jsonl must not start with a UTF-8 BOM');
  }
  if (text.includes('\r')) {
    errors.push('memories.jsonl must use LF line endings only');
  }
  if (text !== '' && !text.endsWith('\n')) {
    errors.push('memories.jsonl must end every record with a LF');
  }
  const lines = text === '' ? [] : text.split('\n');
  if (lines.length > 0 && lines[lines.length - 1] === '') lines.pop();
  const seen = new Set<string>();
  const formats: Record<'legacy' | 'v1' | 'v2', number> = { legacy: 0, v1: 0, v2: 0 };
  const statuses: Record<string, number> = { active: 0, superseded: 0, archived: 0 };
  const allowedTop = new Set(['record_format', 'id', 'agent_id', 'meta', 'body', 'source_record_sha256']);
  const personaRe = /^[a-z0-9][a-z0-9_-]{0,31}$/;
  const hex = /^[0-9a-f]{64}$/;

  lines.forEach((line, index) => {
    const label = `memories.jsonl line ${index + 1}`;
    if (line === '') {
      errors.push(`${label} is empty`);
      return;
    }
    const duplicate = findDuplicateJsonKey(line);
    if (duplicate !== null) {
      errors.push(`${label} has a duplicate key: ${duplicate}`);
      return;
    }
    let raw: unknown;
    try {
      raw = JSON.parse(line);
    } catch {
      errors.push(`${label} is not valid JSON`);
      return;
    }
    if (!isRecord(raw)) {
      errors.push(`${label} must be an object`);
      return;
    }
    for (const key of Object.keys(raw)) {
      if (!allowedTop.has(key)) errors.push(`${label} has an unknown top-level field: ${key}`);
    }
    const format = raw['record_format'];
    if (format !== 'legacy' && format !== 'v1' && format !== 'v2') {
      errors.push(`${label}.record_format is invalid`);
      return;
    }
    const id = raw['id'];
    if (typeof id !== 'string') {
      errors.push(`${label}.id must be a string`);
      return;
    }
    try {
      assertMemoryId(id);
    } catch {
      errors.push(`${label}.id is not a valid memory id`);
    }
    if (seen.has(id)) errors.push(`${label} repeats memory id ${id}`);
    seen.add(id);

    const agentId = raw['agent_id'];
    if (typeof agentId !== 'string' || agentId !== manifest.source_agent_id) {
      errors.push(`${label}.agent_id must equal manifest.source_agent_id`);
    }
    const body = raw['body'];
    if (typeof body !== 'string') errors.push(`${label}.body must be a string`);
    const digest = raw['source_record_sha256'];
    if (typeof digest !== 'string' || !hex.test(digest)) {
      errors.push(`${label}.source_record_sha256 is invalid`);
    }

    const meta = raw['meta'];
    if (!isRecord(meta)) {
      errors.push(`${label}.meta must be an object`);
      return;
    }
    if (meta['id'] !== id) errors.push(`${label}.meta.id must equal the top-level id`);
    if (meta['agentId'] !== agentId) errors.push(`${label}.meta.agentId must equal the top-level agent_id`);
    const schemaVersion = meta['schemaVersion'];
    const expected = format === 'legacy' ? 0 : format === 'v1' ? 1 : 2;
    if (schemaVersion !== expected) {
      errors.push(`${label}.meta.schemaVersion must be ${expected} for record_format ${format}`);
    }
    if (format === 'v2') {
      const personaId = meta['personaId'];
      if (typeof personaId !== 'string' || !personaRe.test(personaId)) {
        errors.push(`${label}.meta.personaId is required and must be a valid persona id`);
      }
    } else if ('personaId' in meta) {
      errors.push(`${label}.meta.personaId must not appear on a ${format} record`);
    }

    formats[format] += 1;
    if (format === 'legacy') {
      statuses['active'] = (statuses['active'] ?? 0) + 1;
    } else {
      const status = meta['status'];
      if (status !== 'active' && status !== 'superseded' && status !== 'archived') {
        errors.push(`${label}.meta.status is invalid`);
      } else {
        statuses[status] = (statuses[status] ?? 0) + 1;
      }
    }
  });

  if (lines.length !== manifest.memory_count) {
    errors.push(
      `manifest.memory_count ${manifest.memory_count} does not match ${lines.length} JSONL line(s)`,
    );
  }
  if (manifest.legacy_count !== formats.legacy || manifest.v1_count !== formats.v1 || manifest.v2_count !== formats.v2) {
    errors.push('manifest legacy/v1/v2 counts do not match the JSONL record formats');
  }
  const statusTotal = statuses['active']! + statuses['superseded']! + statuses['archived']!;
  if (statusTotal !== manifest.memory_count) {
    errors.push('JSONL status counts do not match manifest.memory_count');
  }
  for (const status of STATUSES) {
    if ((statuses[status] ?? 0) !== manifest.status_counts[status]) {
      errors.push(`manifest.status_counts.${status} does not match the JSONL records`);
    }
  }
}


function validateTombstonePayload(
  payload: PayloadCheck,
  path: string,
  ledgerBytes: Buffer,
  ledgerMeta: DeletionLedgerV3,
  allowedAgents: Set<string>,
  sourceAgent?: string,
): void {
  let parsed: TombstoneLedger;
  try {
    parsed = parseTombstoneLedger(ledgerBytes);
  } catch (error) {
    payload.errors.push(
      `${path} is not a valid tombstone ledger: ${error instanceof Error ? error.message : String(error)}`,
    );
    return;
  }
  if (ledgerMeta.path !== path) {
    payload.errors.push(`manifest.deletion_ledger.path must equal ${path}`);
  }
  if (ledgerMeta.tombstone_count !== parsed.records.length) {
    payload.errors.push('manifest.deletion_ledger.tombstone_count does not match the payload');
  }
  if (ledgerMeta.bytes !== ledgerBytes.length) {
    payload.errors.push('manifest.deletion_ledger.bytes does not match the payload');
  }
  if (ledgerMeta.sha256 !== sha256(ledgerBytes)) {
    payload.errors.push('manifest.deletion_ledger.sha256 does not match the payload');
  }
  for (const record of parsed.records) {
    if (!allowedAgents.has(record.agent_id)) {
      payload.errors.push(
        sourceAgent === undefined
          ? `tombstone references agent not declared in the backup: ${record.agent_id}`
          : `tombstone belongs to ${record.agent_id}, not source agent ${sourceAgent}`,
      );
    }
  }
  const file = payload.files.find((entry) => entry.path === path);
  if (file === undefined) {
    payload.errors.push(`manifest.files does not list ${path}`);
    return;
  }
  if (file.bytes !== ledgerBytes.length) payload.errors.push(`manifest.files bytes mismatch for ${path}`);
  if (file.sha256 !== ledgerMeta.sha256) payload.errors.push(`manifest.files sha256 mismatch for ${path}`);
}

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
    const exportManifest = manifest as ExportManifest;
    if (exportManifest.format_version !== 3 && tombstones && tombstones.data.length !== 0) {
      payload.errors.push('tombstones.jsonl must be empty in 1a; deletion history is unavailable');
    }
    if (exportManifest.format_version === 2) checkExportJsonlV2(payload, exportManifest);
    if (exportManifest.format_version === 3) {
      checkExportJsonlV2(payload, exportManifest);
      if (tombstones) {
        validateTombstonePayload(
          payload,
          'tombstones.jsonl',
          tombstones.data,
          exportManifest.deletion_ledger as DeletionLedgerV3,
          new Set([exportManifest.source_agent_id]),
          exportManifest.source_agent_id,
        );
      }
    }
    return;
  }

  const backup = manifest as BackupManifest;
  if (backup.format_version === 2) {
    checkBackupPayloadV2(payload, backup);
    return;
  }
  if (backup.format_version === 3) {
    checkBackupPayloadV2(payload, backup, true);
    const ledgerEntry = payload.entries.find((entry) => entry.name === 'snapshot/tombstones.jsonl');
    if (ledgerEntry !== undefined) {
      validateTombstonePayload(
        payload,
        'snapshot/tombstones.jsonl',
        ledgerEntry.data,
        backup.deletion_ledger as DeletionLedgerV3,
        new Set(backup.agents.map((agent) => agent.agent_id)),
      );
    }
    return;
  }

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

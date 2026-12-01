import { mkdirSync } from 'node:fs';
import { basename, dirname, isAbsolute } from 'node:path';
import { assertAgentId } from '../core/access-policy.ts';
import { IntegrityError, NotFoundError, SecurityError, ValidationError } from '../core/errors.ts';
import {
  lstatOrNull,
  readFileVerified,
  writeFileAtomic,
} from '../core/fs-safe.ts';
import { loadRepo } from '../memory-repo/repo.ts';
import type { RepoRecord } from '../memory-repo/types.ts';
import { withHostFileLock } from './file-lock.ts';

export const BINDINGS_FORMAT = 'agentmemory-preset-bindings' as const;
export const BINDINGS_FORMAT_VERSION = 1 as const;

export interface PresetBinding {
  preset_id: string;
  agent_id: string;
  repo_root: string;
  created_at: string;
}

export interface HostBindingsFile {
  format: typeof BINDINGS_FORMAT;
  format_version: typeof BINDINGS_FORMAT_VERSION;
  primary_agent_id: string;
  updated_at: string;
  bindings: Record<string, PresetBinding>;
}

export interface BindPresetInput {
  presetId: string;
  agentId: string;
  repoRoot: string;
  now?: Date;
}

const PRESET_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;
const ISO_RE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,3})?Z$/;

function assertPresetId(value: unknown): string {
  if (typeof value !== 'string' || !PRESET_RE.test(value)) {
    throw new ValidationError(`invalid preset id: ${JSON.stringify(value)}`);
  }
  return value;
}

function assertIso(value: unknown, field: string): string {
  if (typeof value !== 'string' || !ISO_RE.test(value) || Number.isNaN(Date.parse(value))) {
    throw new IntegrityError(`${field} must be a canonical UTC ISO timestamp`);
  }
  return value;
}

function onlyKeys(value: Record<string, unknown>, allowed: readonly string[], label: string): void {
  for (const key of Object.keys(value)) {
    if (!allowed.includes(key)) throw new IntegrityError(`${label} has an unknown field: ${key}`);
  }
}

function ensureParent(path: string): void {
  const parent = dirname(path);
  const stat = lstatOrNull(parent);
  if (stat === null) mkdirSync(parent, { recursive: true, mode: 0o700 });
  else if (stat.isSymbolicLink()) throw new SecurityError(`refusing linked binding directory: ${parent}`);
  else if (!stat.isDirectory()) throw new SecurityError(`binding parent is not a directory: ${parent}`);
}

function serialize(bindings: HostBindingsFile): string {
  const sorted: Record<string, PresetBinding> = {};
  for (const key of Object.keys(bindings.bindings).sort()) {
    sorted[key] = bindings.bindings[key]!;
  }
  return JSON.stringify({ ...bindings, bindings: sorted }, null, 2) + '\n';
}

export function initHostBindings(path: string, primaryAgentId: string, now = new Date()): HostBindingsFile {
  const primary = assertAgentId(primaryAgentId);
  return withHostFileLock(path, () => {
    if (lstatOrNull(path) !== null) throw new ValidationError(`bindings already exist at ${path}`);
    ensureParent(path);
    const file: HostBindingsFile = {
      format: BINDINGS_FORMAT,
      format_version: BINDINGS_FORMAT_VERSION,
      primary_agent_id: primary,
      updated_at: now.toISOString(),
      bindings: {},
    };
    writeFileAtomic(dirname(path), basename(path), serialize(file));
    return file;
  });
}

export function loadHostBindings(path: string): HostBindingsFile {
  if (lstatOrNull(path) === null) throw new NotFoundError(`preset bindings not found at ${path}`);
  let raw: unknown;
  try {
    raw = JSON.parse(readFileVerified(path, 'preset bindings').toString('utf8'));
  } catch {
    throw new IntegrityError('preset bindings are not valid JSON');
  }
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) {
    throw new IntegrityError('preset bindings must be an object');
  }
  const value = raw as Record<string, unknown>;
  onlyKeys(value, ['format', 'format_version', 'primary_agent_id', 'updated_at', 'bindings'], 'bindings');
  if (value['format'] !== BINDINGS_FORMAT) throw new IntegrityError(`bindings.format must be "${BINDINGS_FORMAT}"`);
  if (value['format_version'] !== BINDINGS_FORMAT_VERSION) {
    throw new IntegrityError(`bindings.format_version must be ${BINDINGS_FORMAT_VERSION}`);
  }
  const primary = assertAgentId(value['primary_agent_id']);
  const updatedAt = assertIso(value['updated_at'], 'bindings.updated_at');
  if (typeof value['bindings'] !== 'object' || value['bindings'] === null || Array.isArray(value['bindings'])) {
    throw new IntegrityError('bindings.bindings must be an object');
  }
  const bindings: Record<string, PresetBinding> = {};
  for (const [key, entry] of Object.entries(value['bindings'])) {
    const preset = assertPresetId(key);
    if (typeof entry !== 'object' || entry === null || Array.isArray(entry)) {
      throw new IntegrityError(`bindings.${preset} must be an object`);
    }
    const record = entry as Record<string, unknown>;
    onlyKeys(record, ['preset_id', 'agent_id', 'repo_root', 'created_at'], `bindings.${preset}`);
    if (record['preset_id'] !== preset) throw new IntegrityError(`bindings.${preset}.preset_id does not match its key`);
    const agentId = assertAgentId(record['agent_id']);
    if (typeof record['repo_root'] !== 'string' || !isAbsolute(record['repo_root'])) {
      throw new IntegrityError(`bindings.${preset}.repo_root must be an absolute path`);
    }
    const createdAt = assertIso(record['created_at'], `bindings.${preset}.created_at`);
    bindings[preset] = { preset_id: preset, agent_id: agentId, repo_root: record['repo_root'], created_at: createdAt };
  }
  return {
    format: BINDINGS_FORMAT,
    format_version: BINDINGS_FORMAT_VERSION,
    primary_agent_id: primary,
    updated_at: updatedAt,
    bindings,
  };
}

function writeBindings(path: string, file: HostBindingsFile): void {
  ensureParent(path);
  writeFileAtomic(dirname(path), basename(path), serialize(file));
}

export function bindPreset(path: string, input: BindPresetInput): PresetBinding {
  const preset = assertPresetId(input.presetId);
  const agentId = assertAgentId(input.agentId);
  const repo = loadRepo(input.repoRoot);
  if (repo.record.agent_id !== agentId) {
    throw new ValidationError(
      `repository ${repo.root} belongs to ${repo.record.agent_id}, not ${agentId}`,
    );
  }

  const file = loadHostBindings(path);
  const existing = file.bindings[preset];
  if (existing !== undefined) {
    if (existing.agent_id === agentId && existing.repo_root === repo.root) return existing;
    throw new ValidationError(`preset ${preset} is already bound; refusing a silent rebind`);
  }

  return withHostFileLock(path, () => {
    const locked = loadHostBindings(path);
    const lockedExisting = locked.bindings[preset];
    if (lockedExisting !== undefined) {
      if (lockedExisting.agent_id === agentId && lockedExisting.repo_root === repo.root) {
        return lockedExisting;
      }
      throw new ValidationError(`preset ${preset} is already bound; refusing a silent rebind`);
    }

    if (agentId === locked.primary_agent_id) {
      for (const [otherPreset, other] of Object.entries(locked.bindings)) {
        if (otherPreset !== preset && other.agent_id === agentId && other.repo_root !== repo.root) {
          throw new ValidationError(
            `primary Agent ${agentId} already uses repository ${other.repo_root} via preset ${otherPreset}; ` +
              'all presets for one Agent must share one repository',
          );
        }
      }
    } else {
      for (const [otherPreset, other] of Object.entries(locked.bindings)) {
        if (otherPreset !== preset && other.agent_id === agentId) {
          throw new ValidationError(
            `agent ${agentId} already uses preset ${otherPreset}; external Agents allow one preset`,
          );
        }
      }
    }

    const now = input.now ?? new Date();
    const binding: PresetBinding = {
      preset_id: preset,
      agent_id: agentId,
      repo_root: repo.root,
      created_at: now.toISOString(),
    };
    locked.bindings[preset] = binding;
    locked.updated_at = now.toISOString();
    writeBindings(path, locked);
    return binding;
  });
}

export function resolvePreset(path: string, presetId: string): { binding: PresetBinding; repo: RepoRecord } {
  const preset = assertPresetId(presetId);
  const file = loadHostBindings(path);
  const binding = file.bindings[preset];
  if (binding === undefined) throw new NotFoundError(`preset ${preset} has no repository binding`);
  const repo = loadRepo(binding.repo_root);
  if (repo.record.agent_id !== binding.agent_id) {
    throw new IntegrityError(
      `binding ${preset} points at a repository owned by ${repo.record.agent_id}, not ${binding.agent_id}`,
    );
  }
  return { binding, repo: repo.record };
}

export function listPresetBindings(path: string): PresetBinding[] {
  const file = loadHostBindings(path);
  return Object.values(file.bindings).sort((left, right) => left.preset_id.localeCompare(right.preset_id));
}

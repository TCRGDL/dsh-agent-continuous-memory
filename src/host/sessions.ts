import { mkdirSync } from 'node:fs';
import { basename, dirname } from 'node:path';
import { assertAgentId } from '../core/access-policy.ts';
import { IntegrityError, NotFoundError, SecurityError, ValidationError } from '../core/errors.ts';
import { lstatOrNull, readFileVerified, writeFileAtomic } from '../core/fs-safe.ts';
import { resolvePreset } from './bindings.ts';
import type { PresetBinding } from './bindings.ts';
import { withHostFileLock } from './file-lock.ts';
import type { RepoRecord } from '../memory-repo/types.ts';

export const SESSION_BINDINGS_FORMAT = 'agentmemory-session-bindings' as const;
export const SESSION_BINDINGS_FORMAT_VERSION = 1 as const;

export interface SessionBinding {
  host: string;
  session_id: string;
  preset_id: string;
  agent_id: string;
  repo_root: string;
  created_at: string;
}

export interface SessionBindingsFile {
  format: typeof SESSION_BINDINGS_FORMAT;
  format_version: typeof SESSION_BINDINGS_FORMAT_VERSION;
  updated_at: string;
  bindings: SessionBinding[];
}

export interface BindSessionInput {
  host: string;
  sessionId: string;
  presetId: string;
  now?: Date;
}

const HOST_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;
const PRESET_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;
const ISO_RE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,3})?Z$/;

function assertHost(value: unknown): string {
  if (typeof value !== 'string' || !HOST_RE.test(value)) {
    throw new ValidationError(`invalid host namespace: ${JSON.stringify(value)}`);
  }
  return value;
}

function assertPreset(value: unknown): string {
  if (typeof value !== 'string' || !PRESET_RE.test(value)) {
    throw new ValidationError(`invalid preset id: ${JSON.stringify(value)}`);
  }
  return value;
}

function assertSessionId(value: unknown): string {
  if (typeof value !== 'string' || value.trim() === '' || value.length > 256 || value.includes('\u0000')) {
    throw new ValidationError('session id must be a non-empty string of at most 256 characters');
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
  else if (stat.isSymbolicLink()) throw new SecurityError(`refusing linked session directory: ${parent}`);
  else if (!stat.isDirectory()) throw new SecurityError(`session parent is not a directory: ${parent}`);
}

function serialize(file: SessionBindingsFile): string {
  const bindings = [...file.bindings].sort((left, right) => {
    const hostOrder = left.host.localeCompare(right.host);
    return hostOrder === 0 ? left.session_id.localeCompare(right.session_id) : hostOrder;
  });
  return JSON.stringify({ ...file, bindings }, null, 2) + '\n';
}

export function initSessionBindings(path: string, now = new Date()): SessionBindingsFile {
  return withHostFileLock(path, () => {
    if (lstatOrNull(path) !== null) throw new ValidationError(`session bindings already exist at ${path}`);
    ensureParent(path);
    const file: SessionBindingsFile = {
      format: SESSION_BINDINGS_FORMAT,
      format_version: SESSION_BINDINGS_FORMAT_VERSION,
      updated_at: now.toISOString(),
      bindings: [],
    };
    writeFileAtomic(dirname(path), basename(path), serialize(file));
    return file;
  });
}

export function loadSessionBindings(path: string): SessionBindingsFile {
  if (lstatOrNull(path) === null) throw new NotFoundError(`session bindings not found at ${path}`);
  let raw: unknown;
  try {
    raw = JSON.parse(readFileVerified(path, 'session bindings').toString('utf8'));
  } catch {
    throw new IntegrityError('session bindings are not valid JSON');
  }
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) {
    throw new IntegrityError('session bindings must be an object');
  }
  const value = raw as Record<string, unknown>;
  onlyKeys(value, ['format', 'format_version', 'updated_at', 'bindings'], 'session bindings');
  if (value['format'] !== SESSION_BINDINGS_FORMAT) {
    throw new IntegrityError(`session bindings format must be "${SESSION_BINDINGS_FORMAT}"`);
  }
  if (value['format_version'] !== SESSION_BINDINGS_FORMAT_VERSION) {
    throw new IntegrityError(`session bindings version must be ${SESSION_BINDINGS_FORMAT_VERSION}`);
  }
  const updatedAt = assertIso(value['updated_at'], 'session bindings.updated_at');
  if (!Array.isArray(value['bindings'])) throw new IntegrityError('session bindings.bindings must be an array');
  const bindings: SessionBinding[] = [];
  const seen = new Set<string>();
  for (const [index, entry] of value['bindings'].entries()) {
    if (typeof entry !== 'object' || entry === null || Array.isArray(entry)) {
      throw new IntegrityError(`session bindings[${index}] must be an object`);
    }
    const record = entry as Record<string, unknown>;
    onlyKeys(record, ['host', 'session_id', 'preset_id', 'agent_id', 'repo_root', 'created_at'], `session bindings[${index}]`);
    const host = assertHost(record['host']);
    const sessionId = assertSessionId(record['session_id']);
    const key = `${host}\u0000${sessionId}`;
    if (seen.has(key)) throw new IntegrityError(`duplicate session binding for ${host}/${sessionId}`);
    seen.add(key);
    const preset = assertPreset(record['preset_id']);
    const agentId = assertAgentId(record['agent_id']);
    if (typeof record['repo_root'] !== 'string' || record['repo_root'] === '') {
      throw new IntegrityError(`session bindings[${index}].repo_root must be a non-empty string`);
    }
    const createdAt = assertIso(record['created_at'], `session bindings[${index}].created_at`);
    bindings.push({
      host,
      session_id: sessionId,
      preset_id: preset,
      agent_id: agentId,
      repo_root: record['repo_root'],
      created_at: createdAt,
    });
  }
  return {
    format: SESSION_BINDINGS_FORMAT,
    format_version: SESSION_BINDINGS_FORMAT_VERSION,
    updated_at: updatedAt,
    bindings,
  };
}

function write(path: string, file: SessionBindingsFile): void {
  ensureParent(path);
  writeFileAtomic(dirname(path), basename(path), serialize(file));
}

export function bindSession(
  presetBindingsPath: string,
  sessionsPath: string,
  input: BindSessionInput,
): SessionBinding {
  const host = assertHost(input.host);
  const sessionId = assertSessionId(input.sessionId);
  const preset = assertPreset(input.presetId);
  const resolved = resolvePreset(presetBindingsPath, preset);

  return withHostFileLock(sessionsPath, () => {
    const file = loadSessionBindings(sessionsPath);
    const existing = file.bindings.find((entry) => entry.host === host && entry.session_id === sessionId);
    if (existing !== undefined) {
      if (
        existing.preset_id === preset &&
        existing.agent_id === resolved.repo.agent_id &&
        existing.repo_root === resolved.binding.repo_root
      ) {
        return existing;
      }
      throw new ValidationError(`session ${host}/${sessionId} is already bound; refusing a silent rebind`);
    }

    const now = input.now ?? new Date();
    const binding: SessionBinding = {
      host,
      session_id: sessionId,
      preset_id: preset,
      agent_id: resolved.repo.agent_id,
      repo_root: resolved.binding.repo_root,
      created_at: now.toISOString(),
    };
    file.bindings.push(binding);
    file.updated_at = now.toISOString();
    write(sessionsPath, file);
    return binding;
  });
}

export function resolveSession(
  presetBindingsPath: string,
  sessionsPath: string,
  host: string,
  sessionId: string,
): { binding: SessionBinding; preset: PresetBinding; repo: RepoRecord } {
  const h = assertHost(host);
  const s = assertSessionId(sessionId);
  const file = loadSessionBindings(sessionsPath);
  const binding = file.bindings.find((entry) => entry.host === h && entry.session_id === s);
  if (binding === undefined) throw new NotFoundError(`session ${h}/${s} has no Agent binding`);
  const resolved = resolvePreset(presetBindingsPath, binding.preset_id);
  if (
    resolved.repo.agent_id !== binding.agent_id ||
    resolved.binding.repo_root !== binding.repo_root
  ) {
    throw new IntegrityError(`session ${h}/${s} no longer matches its preset binding`);
  }
  return { binding, preset: resolved.binding, repo: resolved.repo };
}

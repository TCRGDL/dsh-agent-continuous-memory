/**
 * Workspace and root registry schemas (stage 1a-7.1).
 *
 * Both files are trust boundaries: they are small, strictly shaped JSON files
 * that the backup must copy byte-for-byte and validate independently. The
 * reader never mutates them and never fills missing identity data.
 */

import { assertAgentId } from '../core/access-policy.ts';
import { ValidationError } from '../core/errors.ts';
import { isCanonicalUtc, isRecord, findDuplicateJsonKey } from './json.ts';

export const WORKSPACE_LIMITS = {
  maxWorkspaceBytes: 64 * 1024,
  maxRegistryBytes: 256 * 1024,
  maxPersonas: 64,
  maxRegistryAgents: 100_000,
} as const;

const PERSONA_ID = /^[a-z0-9][a-z0-9_-]{0,31}$/;
const CONFIG_REF = /^host:[a-z0-9][a-z0-9_-]{0,63}(?:\/[a-z0-9][a-z0-9_-]{0,63}){0,3}$/;
const HEX_SHA256 = /^[0-9a-f]{64}$/;
const CONTROL_CHARS = /[\u0000-\u001f\u007f]/;

export type PersonaStatus = 'active' | 'disabled';

export interface PersonaRecord {
  personaId: string;
  displayName: string;
  status: PersonaStatus;
  createdAt: string;
  configRef?: string;
}

export interface WorkspaceRecord {
  agentId: string;
  displayName: string;
  createdAt: string;
  templateVersion: number;
  mainPersonaId: 'main';
  personas: PersonaRecord[];
}

export interface RegistryEntry {
  workspaceSha256: string;
  initializedAt: string;
  templateVersion: number;
}

export interface WorkspaceRegistryRecord {
  updatedAt: string;
  agents: Map<string, RegistryEntry>;
}

export type WorkspaceState =
  | 'initialized'
  | 'uninitialized'
  | 'pre_workspace_root'
  | 'unregistered_workspace'
  | 'missing_workspace'
  | 'corrupt_workspace'
  | 'registry_absent_with_workspace';

export interface WorkspaceSummary {
  state: WorkspaceState;
  present: boolean;
  format_version: 1 | null;
  template_version: number | null;
  main_persona_id: 'main' | null;
  persona_count: number;
}

function decodeUtf8(buffer: Buffer, label: string): string {
  try {
    const text = new TextDecoder('utf-8', { fatal: true }).decode(buffer);
    if (text.startsWith('\uFEFF')) {
      throw new ValidationError(`${label} must not start with a UTF-8 BOM`);
    }
    return text;
  } catch (error) {
    if (error instanceof ValidationError) throw error;
    throw new ValidationError(`${label} is not valid UTF-8`);
  }
}

function parseObject(buffer: Buffer, maxBytes: number, label: string): Record<string, unknown> {
  if (buffer.length > maxBytes) {
    throw new ValidationError(`${label} is ${buffer.length} bytes, above the ${maxBytes}-byte limit`);
  }
  const text = decodeUtf8(buffer, label);
  const duplicate = findDuplicateJsonKey(text);
  if (duplicate !== null) throw new ValidationError(`${label} has a duplicate key: ${duplicate}`);
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch {
    throw new ValidationError(`${label} is not valid JSON`);
  }
  if (!isRecord(raw)) throw new ValidationError(`${label} must be a JSON object`);
  return raw;
}

function assertExactKeys(
  value: Record<string, unknown>,
  required: readonly string[],
  optional: readonly string[],
  label: string,
): void {
  for (const key of required) {
    if (!(key in value)) throw new ValidationError(`${label}.${key} is required`);
  }
  const allowed = new Set([...required, ...optional]);
  for (const key of Object.keys(value)) {
    if (!allowed.has(key)) throw new ValidationError(`${label}.${key} is not an allowed field`);
  }
}

function boundedString(value: unknown, label: string, maxCodePoints: number): string {
  if (typeof value !== 'string' || value.length === 0) {
    throw new ValidationError(`${label} must be a non-empty string`);
  }
  if (CONTROL_CHARS.test(value)) throw new ValidationError(`${label} must not contain control characters`);
  if ([...value].length > maxCodePoints) {
    throw new ValidationError(`${label} must be at most ${maxCodePoints} characters`);
  }
  return value;
}

function positiveInt(value: unknown, label: string, max: number): number {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 1 || value > max) {
    throw new ValidationError(`${label} must be an integer between 1 and ${max}`);
  }
  return value;
}

export function parseWorkspace(buffer: Buffer, expectedAgentId: string): WorkspaceRecord {
  const raw = parseObject(buffer, WORKSPACE_LIMITS.maxWorkspaceBytes, 'workspace.json');
  assertExactKeys(
    raw,
    [
      'format',
      'format_version',
      'agent_id',
      'display_name',
      'created_at',
      'template_version',
      'main_persona_id',
      'personas',
    ],
    [],
    'workspace.json',
  );

  if (raw['format'] !== 'agentmemory-workspace') {
    throw new ValidationError('workspace.json.format must be "agentmemory-workspace"');
  }
  if (raw['format_version'] !== 1) {
    throw new ValidationError('workspace.json.format_version must be 1');
  }

  const agentId = raw['agent_id'];
  if (typeof agentId !== 'string' || agentId !== expectedAgentId) {
    throw new ValidationError('workspace.json.agent_id must match its agent directory');
  }
  assertAgentId(agentId);
  const displayName = boundedString(raw['display_name'], 'workspace.json.display_name', 128);
  if (!isCanonicalUtc(raw['created_at'])) {
    throw new ValidationError('workspace.json.created_at must be a canonical UTC timestamp');
  }
  const templateVersion = positiveInt(raw['template_version'], 'workspace.json.template_version', 1_000_000);
  if (raw['main_persona_id'] !== 'main') {
    throw new ValidationError('workspace.json.main_persona_id must be "main"');
  }

  const personasRaw = raw['personas'];
  if (!Array.isArray(personasRaw) || personasRaw.length < 1 || personasRaw.length > WORKSPACE_LIMITS.maxPersonas) {
    throw new ValidationError(
      `workspace.json.personas must contain 1..${WORKSPACE_LIMITS.maxPersonas} entries`,
    );
  }

  const personas: PersonaRecord[] = [];
  const seen = new Set<string>();
  personasRaw.forEach((entry, index) => {
    const label = `workspace.json.personas[${index}]`;
    if (!isRecord(entry)) throw new ValidationError(`${label} must be an object`);
    assertExactKeys(
      entry,
      ['persona_id', 'display_name', 'status', 'created_at'],
      ['config_ref'],
      label,
    );
    const personaId = entry['persona_id'];
    if (typeof personaId !== 'string' || !PERSONA_ID.test(personaId)) {
      throw new ValidationError(`${label}.persona_id is invalid`);
    }
    if (seen.has(personaId)) throw new ValidationError(`${label}.persona_id is duplicated: ${personaId}`);
    seen.add(personaId);
    const name = boundedString(entry['display_name'], `${label}.display_name`, 64);
    const status = entry['status'];
    if (status !== 'active' && status !== 'disabled') {
      throw new ValidationError(`${label}.status must be "active" or "disabled"`);
    }
    if (!isCanonicalUtc(entry['created_at'])) {
      throw new ValidationError(`${label}.created_at must be a canonical UTC timestamp`);
    }
    let configRef: string | undefined;
    if (entry['config_ref'] !== undefined) {
      const ref = entry['config_ref'];
      if (typeof ref !== 'string' || !CONFIG_REF.test(ref)) {
        throw new ValidationError(`${label}.config_ref is not a valid host reference`);
      }
      configRef = ref;
    }
    personas.push({
      personaId,
      displayName: name,
      status,
      createdAt: entry['created_at'] as string,
      ...(configRef === undefined ? {} : { configRef }),
    });
  });

  const main = personas.find((persona) => persona.personaId === 'main');
  if (main === undefined) {
    throw new ValidationError('workspace.json.personas must include the main persona');
  }
  if (main.status !== 'active') {
    throw new ValidationError('workspace.json main persona must stay active');
  }

  return {
    agentId,
    displayName,
    createdAt: raw['created_at'] as string,
    templateVersion,
    mainPersonaId: 'main',
    personas,
  };
}

export function parseWorkspaceRegistry(buffer: Buffer): WorkspaceRegistryRecord {
  const raw = parseObject(buffer, WORKSPACE_LIMITS.maxRegistryBytes, 'workspace-registry.json');
  assertExactKeys(raw, ['format', 'format_version', 'updated_at', 'agents'], [], 'workspace-registry.json');
  if (raw['format'] !== 'agentmemory-workspace-registry') {
    throw new ValidationError('workspace-registry.json.format must be "agentmemory-workspace-registry"');
  }
  if (raw['format_version'] !== 1) {
    throw new ValidationError('workspace-registry.json.format_version must be 1');
  }
  if (!isCanonicalUtc(raw['updated_at'])) {
    throw new ValidationError('workspace-registry.json.updated_at must be a canonical UTC timestamp');
  }
  const agentsRaw = raw['agents'];
  if (!isRecord(agentsRaw)) throw new ValidationError('workspace-registry.json.agents must be an object');
  if (Object.keys(agentsRaw).length > WORKSPACE_LIMITS.maxRegistryAgents) {
    throw new ValidationError('workspace-registry.json has too many agent entries');
  }

  const agents = new Map<string, RegistryEntry>();
  for (const [agentId, entry] of Object.entries(agentsRaw)) {
    assertAgentId(agentId);
    if (!isRecord(entry)) {
      throw new ValidationError(`workspace-registry.json.agents.${agentId} must be an object`);
    }
    assertExactKeys(
      entry,
      ['workspace_sha256', 'initialized_at', 'template_version'],
      [],
      `workspace-registry.json.agents.${agentId}`,
    );
    const digest = entry['workspace_sha256'];
    if (typeof digest !== 'string' || !HEX_SHA256.test(digest)) {
      throw new ValidationError(`workspace-registry.json.agents.${agentId}.workspace_sha256 is invalid`);
    }
    if (!isCanonicalUtc(entry['initialized_at'])) {
      throw new ValidationError(`workspace-registry.json.agents.${agentId}.initialized_at is invalid`);
    }
    const templateVersion = positiveInt(
      entry['template_version'],
      `workspace-registry.json.agents.${agentId}.template_version`,
      1_000_000,
    );
    agents.set(agentId, {
      workspaceSha256: digest,
      initializedAt: entry['initialized_at'] as string,
      templateVersion,
    });
  }
  return { updatedAt: raw['updated_at'] as string, agents };
}

export function workspaceSummary(record: WorkspaceRecord): WorkspaceSummary {
  return {
    state: 'initialized',
    present: true,
    format_version: 1,
    template_version: record.templateVersion,
    main_persona_id: 'main',
    persona_count: record.personas.length,
  };
}

export function emptyWorkspaceSummary(state: 'uninitialized' | 'pre_workspace_root'): WorkspaceSummary {
  return {
    state,
    present: false,
    format_version: null,
    template_version: null,
    main_persona_id: null,
    persona_count: 0,
  };
}

/**
 * Front matter for both formats.
 *
 * Legacy cards (no `schema_version`) keep the original five-key shape and are
 * parsed leniently enough to stay readable. v1 cards are validated strictly: a
 * card that claims `schema_version: "1"` is never silently downgraded to the
 * legacy reader when a field is missing, mistyped or out of range.
 */

import { ValidationError } from '../core/errors.ts';
import {
  CERTAINTIES,
  V1_CLASSIFIED_BY_VALUES,
  CONTENT_CLASSES,
  LEGACY_KINDS,
  MEMORY_ORIGINS,
  MEMORY_STATUSES,
  SENSITIVITIES,
  V1_KINDS,
} from '../core/memory-types.ts';
import type {
  Certainty,
  V1ClassifiedBy,
  ContentClass,
  LegacyKind,
  LegacyMeta,
  MemoryOrigin,
  MemoryStatus,
  Sensitivity,
  StoredMeta,
  V1Kind,
  V1Meta,
  V2Meta,
} from '../core/memory-types.ts';

export interface ParsedMemory {
  meta: StoredMeta;
  body: string;
}

type Fields = Map<string, string>;

interface Split {
  fields: Fields;
  body: string;
}

function splitFrontMatter(text: string, sourcePath: string): Split {
  const normalized = text.replace(/^\uFEFF/, '').replace(/\r\n/g, '\n');
  if (!normalized.startsWith('---\n')) {
    throw new ValidationError(`${sourcePath}: missing front matter fence`);
  }
  const end = normalized.indexOf('\n---\n', 4);
  if (end === -1) {
    throw new ValidationError(`${sourcePath}: unterminated front matter`);
  }

  const fields: Fields = new Map();
  for (const line of normalized.slice(4, end).split('\n')) {
    if (line.trim() === '') continue;
    const idx = line.indexOf(':');
    if (idx <= 0) {
      throw new ValidationError(`${sourcePath}: malformed front matter line ${JSON.stringify(line)}`);
    }
    const key = line.slice(0, idx).trim();
    // A repeated key is ambiguous input. Refuse it instead of letting Map.set
    // silently keep the last value — "kind" appears twice would otherwise let a
    // hand-edited card change its parsed type without any error.
    if (fields.has(key)) {
      throw new ValidationError(`${sourcePath}: duplicate front matter field "${key}"`);
    }
    fields.set(key, line.slice(idx + 1).trim());
  }

  return { fields, body: normalized.slice(end + 5).replace(/^\n/, '').replace(/\s+$/, '') };
}

function parseScalar(fields: Fields, key: string, sourcePath: string): string {
  const raw = fields.get(key);
  if (raw === undefined) {
    throw new ValidationError(`${sourcePath}: missing front matter field "${key}"`);
  }
  const trimmed = raw.trim();
  if (!trimmed.startsWith('"')) {
    throw new ValidationError(`${sourcePath}: field "${key}" must be a JSON string`);
  }
  let value: unknown;
  try {
    value = JSON.parse(trimmed);
  } catch {
    throw new ValidationError(`${sourcePath}: field "${key}" is not valid JSON`);
  }
  if (typeof value !== 'string') {
    throw new ValidationError(`${sourcePath}: field "${key}" must be a string`);
  }
  return value;
}

function parseOptionalScalar(fields: Fields, key: string, sourcePath: string): string | null {
  const raw = fields.get(key);
  if (raw === undefined || raw.trim() === 'null') return null;
  return parseScalar(fields, key, sourcePath);
}

function parseStringArray(
  fields: Fields,
  key: string,
  sourcePath: string,
  required: boolean,
): string[] {
  const raw = fields.get(key);
  if (raw === undefined) {
    if (required) throw new ValidationError(`${sourcePath}: missing front matter field "${key}"`);
    return [];
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw new ValidationError(`${sourcePath}: field "${key}" must be a JSON array`);
  }
  if (!Array.isArray(parsed) || parsed.some((entry) => typeof entry !== 'string')) {
    throw new ValidationError(`${sourcePath}: field "${key}" must be an array of strings`);
  }
  return parsed as string[];
}

function assertEnum<T extends string>(
  value: string,
  allowed: readonly T[],
  sourcePath: string,
  key: string,
): T {
  if (!allowed.includes(value as T)) {
    throw new ValidationError(
      `${sourcePath}: field "${key}" has invalid value ${JSON.stringify(value)} ` +
        `(expected ${allowed.join('|')})`,
    );
  }
  return value as T;
}

// ---------------------------------------------------------------------------
// Legacy
// ---------------------------------------------------------------------------

function parseLegacy(fields: Fields, sourcePath: string): LegacyMeta {
  const kindRaw = parseScalar(fields, 'kind', sourcePath);
  if (!LEGACY_KINDS.includes(kindRaw as LegacyKind)) {
    throw new ValidationError(`${sourcePath}: unknown legacy kind ${JSON.stringify(kindRaw)}`);
  }

  const rawFlag = (fields.get('contains_raw_conversation') ?? 'true').trim();
  if (rawFlag !== 'true' && rawFlag !== 'false') {
    throw new ValidationError(`${sourcePath}: "contains_raw_conversation" must be true or false`);
  }

  return {
    schemaVersion: 0,
    id: parseScalar(fields, 'id', sourcePath),
    agentId: parseScalar(fields, 'agent_id', sourcePath),
    kind: kindRaw as LegacyKind,
    title: parseScalar(fields, 'title', sourcePath),
    sourceId: parseScalar(fields, 'source_id', sourcePath),
    eventTime: parseOptionalScalar(fields, 'event_time', sourcePath),
    recordedAt: parseScalar(fields, 'recorded_at', sourcePath),
    tags: parseStringArray(fields, 'tags', sourcePath, false),
    containsRawConversation: rawFlag === 'true',
  };
}

// ---------------------------------------------------------------------------
// v1
// ---------------------------------------------------------------------------

function parseV1(fields: Fields, sourcePath: string): V1Meta {
  const version = parseScalar(fields, 'schema_version', sourcePath);
  if (version !== '1') {
    throw new ValidationError(
      `${sourcePath}: unsupported schema_version ${JSON.stringify(version)} (only "1" is known)`,
    );
  }

  return {
    schemaVersion: 1,
    id: parseScalar(fields, 'id', sourcePath),
    agentId: parseScalar(fields, 'agent_id', sourcePath),
    kind: assertEnum<V1Kind>(parseScalar(fields, 'kind', sourcePath), V1_KINDS, sourcePath, 'kind'),
    origin: assertEnum<MemoryOrigin>(
      parseScalar(fields, 'origin', sourcePath),
      MEMORY_ORIGINS,
      sourcePath,
      'origin',
    ),
    contentClass: assertEnum<ContentClass>(
      parseScalar(fields, 'content_class', sourcePath),
      CONTENT_CLASSES,
      sourcePath,
      'content_class',
    ),
    classifiedBy: assertEnum<V1ClassifiedBy>(
      parseScalar(fields, 'classified_by', sourcePath),
      V1_CLASSIFIED_BY_VALUES,
      sourcePath,
      'classified_by',
    ),
    certainty: assertEnum<Certainty>(
      parseScalar(fields, 'certainty', sourcePath),
      CERTAINTIES,
      sourcePath,
      'certainty',
    ),
    sourceRefs: parseStringArray(fields, 'source_refs', sourcePath, true),
    status: assertEnum<MemoryStatus>(
      parseScalar(fields, 'status', sourcePath),
      MEMORY_STATUSES,
      sourcePath,
      'status',
    ),
    supersedes: parseStringArray(fields, 'supersedes', sourcePath, true),
    sensitivity: assertEnum<Sensitivity>(
      parseScalar(fields, 'sensitivity', sourcePath),
      SENSITIVITIES,
      sourcePath,
      'sensitivity',
    ),
    title: parseScalar(fields, 'title', sourcePath),
    eventTime: parseOptionalScalar(fields, 'event_time', sourcePath),
    recordedAt: parseScalar(fields, 'recorded_at', sourcePath),
    tags: parseStringArray(fields, 'tags', sourcePath, false),
  };
}


const V2_FIELDS = new Set([
  'schema_version',
  'id',
  'agent_id',
  'kind',
  'origin',
  'content_class',
  'classified_by',
  'certainty',
  'source_refs',
  'status',
  'supersedes',
  'sensitivity',
  'title',
  'event_time',
  'recorded_at',
  'tags',
  'persona_id',
]);

const PERSONA_ID_RE = /^[a-z0-9][a-z0-9_-]{0,31}$/;

function parseV2(fields: Fields, sourcePath: string): V2Meta {
  const version = parseScalar(fields, 'schema_version', sourcePath);
  if (version !== '2') {
    throw new ValidationError(
      `${sourcePath}: unsupported schema_version ${JSON.stringify(version)} (expected "2")`,
    );
  }
  for (const key of fields.keys()) {
    if (!V2_FIELDS.has(key)) {
      throw new ValidationError(`${sourcePath}: unknown front matter field "${key}"`);
    }
  }
  const personaId = parseScalar(fields, 'persona_id', sourcePath);
  if (!PERSONA_ID_RE.test(personaId)) {
    throw new ValidationError(`${sourcePath}: field "persona_id" has invalid value ${JSON.stringify(personaId)}`);
  }

  return {
    schemaVersion: 2,
    personaId,
    id: parseScalar(fields, 'id', sourcePath),
    agentId: parseScalar(fields, 'agent_id', sourcePath),
    kind: assertEnum<V1Kind>(parseScalar(fields, 'kind', sourcePath), V1_KINDS, sourcePath, 'kind'),
    origin: assertEnum<MemoryOrigin>(
      parseScalar(fields, 'origin', sourcePath),
      MEMORY_ORIGINS,
      sourcePath,
      'origin',
    ),
    contentClass: assertEnum<ContentClass>(
      parseScalar(fields, 'content_class', sourcePath),
      CONTENT_CLASSES,
      sourcePath,
      'content_class',
    ),
    classifiedBy: assertEnum<V1ClassifiedBy>(
      parseScalar(fields, 'classified_by', sourcePath),
      V1_CLASSIFIED_BY_VALUES,
      sourcePath,
      'classified_by',
    ),
    certainty: assertEnum<Certainty>(
      parseScalar(fields, 'certainty', sourcePath),
      CERTAINTIES,
      sourcePath,
      'certainty',
    ),
    sourceRefs: parseStringArray(fields, 'source_refs', sourcePath, true),
    status: assertEnum<MemoryStatus>(
      parseScalar(fields, 'status', sourcePath),
      MEMORY_STATUSES,
      sourcePath,
      'status',
    ),
    supersedes: parseStringArray(fields, 'supersedes', sourcePath, true),
    sensitivity: assertEnum<Sensitivity>(
      parseScalar(fields, 'sensitivity', sourcePath),
      SENSITIVITIES,
      sourcePath,
      'sensitivity',
    ),
    title: parseScalar(fields, 'title', sourcePath),
    eventTime: parseOptionalScalar(fields, 'event_time', sourcePath),
    recordedAt: parseScalar(fields, 'recorded_at', sourcePath),
    tags: parseStringArray(fields, 'tags', sourcePath, false),
  };
}

/**
 * Read-side entry point for the export path. It recognises legacy/v1/v2 by the
 * real front-matter version; it does not enable any v2 write path.
 */
export function parseStoredCard(
  text: string,
  sourcePath: string,
): { meta: StoredMeta | V2Meta; body: string } {
  const { fields, body } = splitFrontMatter(text, sourcePath);
  const version = fields.get('schema_version');
  if (version === undefined) return { meta: parseLegacy(fields, sourcePath), body };
  if (version.trim() === '"1"') return { meta: parseV1(fields, sourcePath), body };
  if (version.trim() === '"2"') return { meta: parseV2(fields, sourcePath), body };
  throw new ValidationError(
    `${sourcePath}: unsupported schema_version ${JSON.stringify(version)} (only "1" and "2" are known)`,
  );
}

export function parseMemory(text: string, sourcePath: string): ParsedMemory {
  return parseStoredCard(text, sourcePath);
}

function parseMemoryLegacyEntry(text: string, sourcePath: string): ParsedMemory {
  const { fields, body } = splitFrontMatter(text, sourcePath);
  const meta = fields.has('schema_version')
    ? parseV1(fields, sourcePath)
    : parseLegacy(fields, sourcePath);
  return { meta, body };
}

// ---------------------------------------------------------------------------
// Serialisation
// ---------------------------------------------------------------------------

function legacyText(meta: LegacyMeta, body: string): string {
  return [
    '---',
    `id: ${JSON.stringify(meta.id)}`,
    `agent_id: ${JSON.stringify(meta.agentId)}`,
    `kind: ${JSON.stringify(meta.kind)}`,
    `title: ${JSON.stringify(meta.title)}`,
    `source_id: ${JSON.stringify(meta.sourceId)}`,
    `event_time: ${meta.eventTime === null ? 'null' : JSON.stringify(meta.eventTime)}`,
    `recorded_at: ${JSON.stringify(meta.recordedAt)}`,
    `tags: ${JSON.stringify(meta.tags)}`,
    `contains_raw_conversation: ${meta.containsRawConversation ? 'true' : 'false'}`,
    '---',
    '',
    body.replace(/\r\n/g, '\n').replace(/\s+$/, ''),
    '',
  ].join('\n');
}

function v1Text(meta: V1Meta, body: string): string {
  return [
    '---',
    'schema_version: "1"',
    `id: ${JSON.stringify(meta.id)}`,
    `agent_id: ${JSON.stringify(meta.agentId)}`,
    `kind: ${JSON.stringify(meta.kind)}`,
    `origin: ${JSON.stringify(meta.origin)}`,
    `content_class: ${JSON.stringify(meta.contentClass)}`,
    `classified_by: ${JSON.stringify(meta.classifiedBy)}`,
    `certainty: ${JSON.stringify(meta.certainty)}`,
    `source_refs: ${JSON.stringify(meta.sourceRefs)}`,
    `status: ${JSON.stringify(meta.status)}`,
    `supersedes: ${JSON.stringify(meta.supersedes)}`,
    `sensitivity: ${JSON.stringify(meta.sensitivity)}`,
    `title: ${JSON.stringify(meta.title)}`,
    `event_time: ${meta.eventTime === null ? 'null' : JSON.stringify(meta.eventTime)}`,
    `recorded_at: ${JSON.stringify(meta.recordedAt)}`,
    `tags: ${JSON.stringify(meta.tags)}`,
    '---',
    '',
    body.replace(/\r\n/g, '\n').replace(/\s+$/, ''),
    '',
  ].join('\n');
}

export function serializeMemory(meta: StoredMeta, body: string): string {
  if (meta.schemaVersion === 2) return v2Text(meta, body);
  if (meta.schemaVersion === 1) return v1Text(meta, body);
  return legacyText(meta, body);
}

export function serializeLegacy(meta: LegacyMeta, body: string): string {
  return legacyText(meta, body);
}

export function serializeV1(meta: V1Meta, body: string): string {
  return v1Text(meta, body);
}

export function serializeV2(meta: V2Meta, body: string): string {
  if (!PERSONA_ID_RE.test(meta.personaId)) {
    throw new ValidationError(
      `cannot serialize v2 card: invalid persona_id ${JSON.stringify(meta.personaId)}`,
    );
  }
  return v2Text(meta, body);
}

function v2Text(meta: V2Meta, body: string): string {
  return [
    '---',
    'schema_version: "2"',
    `id: ${JSON.stringify(meta.id)}`,
    `agent_id: ${JSON.stringify(meta.agentId)}`,
    `kind: ${JSON.stringify(meta.kind)}`,
    `origin: ${JSON.stringify(meta.origin)}`,
    `content_class: ${JSON.stringify(meta.contentClass)}`,
    `classified_by: ${JSON.stringify(meta.classifiedBy)}`,
    `certainty: ${JSON.stringify(meta.certainty)}`,
    `source_refs: ${JSON.stringify(meta.sourceRefs)}`,
    `status: ${JSON.stringify(meta.status)}`,
    `supersedes: ${JSON.stringify(meta.supersedes)}`,
    `sensitivity: ${JSON.stringify(meta.sensitivity)}`,
    `title: ${JSON.stringify(meta.title)}`,
    `event_time: ${meta.eventTime === null ? 'null' : JSON.stringify(meta.eventTime)}`,
    `recorded_at: ${JSON.stringify(meta.recordedAt)}`,
    `tags: ${JSON.stringify(meta.tags)}`,
    `persona_id: ${JSON.stringify(meta.personaId)}`,
    '---',
    '',
    body.replace(/\r\n/g, '\n').replace(/\s+$/, ''),
    '',
  ].join('\n');
}

/**
 * A deliberately tiny front-matter format: `key: "json-string"` lines between
 * `---` fences, followed by the free-form Markdown body.
 *
 * Why not YAML? A YAML parser is a dependency and a foot-gun; JSON string
 * literals are unambiguous, escape-safe, and readable in the file. Tags are a
 * JSON array. Anything else is body text and never parsed.
 */

import { ValidationError } from '../core/errors.ts';
import { MEMORY_KINDS } from '../core/memory-types.ts';
import type { MemoryKind, MemoryMeta } from '../core/memory-types.ts';

export interface ParsedMemory {
  meta: MemoryMeta;
  body: string;
}

const REQUIRED_KEYS = ['id', 'agent_id', 'kind', 'title', 'source_id', 'recorded_at'] as const;

function parseScalar(raw: string, key: string): string {
  const trimmed = raw.trim();
  if (!trimmed.startsWith('"')) {
    throw new ValidationError(`front matter field "${key}" must be a JSON string`);
  }
  try {
    const value: unknown = JSON.parse(trimmed);
    if (typeof value !== 'string') {
      throw new ValidationError(`front matter field "${key}" must be a string`);
    }
    return value;
  } catch (err) {
    if (err instanceof ValidationError) throw err;
    throw new ValidationError(`front matter field "${key}" is not valid JSON`);
  }
}

export function serializeMemory(meta: MemoryMeta, body: string): string {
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

export function parseMemory(text: string, sourcePath: string): ParsedMemory {
  const normalized = text.replace(/^\uFEFF/, '').replace(/\r\n/g, '\n');
  if (!normalized.startsWith('---\n')) {
    throw new ValidationError(`${sourcePath}: missing front matter fence`);
  }
  const end = normalized.indexOf('\n---\n', 4);
  if (end === -1) {
    throw new ValidationError(`${sourcePath}: unterminated front matter`);
  }

  const header = normalized.slice(4, end);
  const body = normalized.slice(end + 5).replace(/^\n/, '');
  const fields = new Map<string, string>();

  for (const line of header.split('\n')) {
    if (line.trim() === '') continue;
    const idx = line.indexOf(':');
    if (idx <= 0) {
      throw new ValidationError(`${sourcePath}: malformed front matter line ${JSON.stringify(line)}`);
    }
    const key = line.slice(0, idx).trim();
    fields.set(key, line.slice(idx + 1).trim());
  }

  for (const key of REQUIRED_KEYS) {
    if (!fields.has(key)) {
      throw new ValidationError(`${sourcePath}: missing front matter field "${key}"`);
    }
  }

  const kindRaw = parseScalar(fields.get('kind') ?? '', 'kind');
  if (!MEMORY_KINDS.includes(kindRaw as MemoryKind)) {
    throw new ValidationError(`${sourcePath}: unknown kind ${JSON.stringify(kindRaw)}`);
  }

  const eventRaw = fields.get('event_time') ?? 'null';
  const eventTime = eventRaw === 'null' ? null : parseScalar(eventRaw, 'event_time');

  let tags: string[] = [];
  const tagsRaw = fields.get('tags');
  if (tagsRaw !== undefined) {
    let parsed: unknown;
    try {
      parsed = JSON.parse(tagsRaw);
    } catch {
      throw new ValidationError(`${sourcePath}: "tags" must be a JSON array`);
    }
    if (!Array.isArray(parsed) || parsed.some((tag) => typeof tag !== 'string')) {
      throw new ValidationError(`${sourcePath}: "tags" must be an array of strings`);
    }
    tags = parsed as string[];
  }

  // Cards written before the field existed are treated as raw conversation:
  // we cannot prove they were distilled, and guessing "safe" is the one guess
  // that must never be made here.
  const rawFlag = (fields.get('contains_raw_conversation') ?? 'true').trim();
  if (rawFlag !== 'true' && rawFlag !== 'false') {
    throw new ValidationError(`${sourcePath}: "contains_raw_conversation" must be true or false`);
  }

  const meta: MemoryMeta = {
    id: parseScalar(fields.get('id') ?? '', 'id'),
    agentId: parseScalar(fields.get('agent_id') ?? '', 'agent_id'),
    kind: kindRaw as MemoryKind,
    title: parseScalar(fields.get('title') ?? '', 'title'),
    sourceId: parseScalar(fields.get('source_id') ?? '', 'source_id'),
    eventTime,
    recordedAt: parseScalar(fields.get('recorded_at') ?? '', 'recorded_at'),
    tags,
    containsRawConversation: rawFlag === 'true',
  };

  return { meta, body: body.replace(/\s+$/, '') };
}

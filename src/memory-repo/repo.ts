import { randomBytes } from 'node:crypto';
import { lstatSync, readdirSync, unlinkSync } from 'node:fs';
import { basename, dirname, join, relative, sep } from 'node:path';
import { assertAgentId } from '../core/access-policy.ts';
import { IntegrityError, NotFoundError, SecurityError, ValidationError } from '../core/errors.ts';
import {
  ensureRootDir,
  ensureSafeSubdir,
  realPath,
  lstatOrNull,
  readFileVerified,
  writeExclusive,
  writeFileAtomic,
} from '../core/fs-safe.ts';
import { parseEntryFile, serializeEntryFile } from './frontmatter.ts';
import { withFileLock } from '../core/file-lock.ts';
import { sha256 } from '../core/hash.ts';
import type { TombstoneRecord } from './tombstones.ts';
import {
  buildTombstone,
  deleteEntryFile,
  readTombstones,
  tombstonePath,
  writeTombstone,
} from './tombstones.ts';
import {
  DEFAULT_TEMPLATE_VERSION,
  ENTRY_IMPORTANCES,
  ENTRY_SCOPES,
  ENTRY_STATUSES,
  ENTRY_TYPES,
  INDEX_VERSION,
  REPO_FORMAT,
  REPO_FORMAT_VERSION,
} from './types.ts';
import type {
  CreateEntryInput,
  EntryMeta,
  EntryRecord,
  EntryScope,
  EntryStatus,
  EntryType,
  IndexEntry,
  IndexFile,
  RepoRecord,
  UpdateEntryInput,
} from './types.ts';

const STRONG_RULES_TEMPLATE = `# Strong Rules

<!-- P0: rules confirmed by the user for this Agent. -->

- This repository belongs to one Agent.
- Never read or write another Agent's repository.
`;

const HANDBOOK_TEMPLATE = `# Memory Handbook

<!-- P1: how this Agent uses the memory repository. -->

New windows read P0/P1 only. Query \`index.json\` only when the task needs history.
`;

function isoNow(at: Date): string {
  return at.toISOString();
}

function idTimestamp(at: Date): string {
  const y = at.getUTCFullYear();
  const m = String(at.getUTCMonth() + 1).padStart(2, '0');
  const d = String(at.getUTCDate()).padStart(2, '0');
  return `${y}${m}${d}`;
}

function newEntryId(at: Date): string {
  return `evt-${idTimestamp(at)}-${randomBytes(6).toString('hex')}`;
}

function assertIso(value: unknown, field: string): string {
  if (typeof value !== 'string' || Number.isNaN(Date.parse(value))) {
    throw new ValidationError(`${field} must be an ISO timestamp`);
  }
  return value;
}

function onlyKeys(value: Record<string, unknown>, allowed: readonly string[], label: string): void {
  for (const key of Object.keys(value)) {
    if (!allowed.includes(key)) throw new ValidationError(`${label} has an unknown field: ${key}`);
  }
}

export function repoPaths(root: string) {
  return {
    repo: join(root, 'repo.json'),
    contracts: join(root, 'contracts'),
    strongRules: join(root, 'contracts', 'strong-rules.md'),
    handbook: join(root, 'contracts', 'handbook.md'),
    entries: join(root, 'entries'),
    agentEntries: join(root, 'entries', 'agent'),
    projectEntries: join(root, 'entries', 'project'),
    index: join(root, 'index.json'),
  };
}

export function loadRepo(root: string): { root: string; record: RepoRecord } {
  const stat = lstatOrNull(root);
  if (stat === null) {
    throw new NotFoundError(`memory repository not found at ${root}`);
  }
  if (stat.isSymbolicLink()) {
    throw new SecurityError(`refusing a symlinked repository root: ${root}`);
  }
  if (!stat.isDirectory()) {
    throw new NotFoundError(`memory repository not found at ${root}`);
  }
  const absolute = realPath(root);
  const repoPath = repoPaths(absolute).repo;
  if (lstatOrNull(repoPath) === null) {
    throw new NotFoundError(`memory repository not found at ${absolute}`);
  }
  const bytes = readFileVerified(repoPath, 'repo.json');
  let raw: unknown;
  try {
    raw = JSON.parse(bytes.toString('utf8'));
  } catch {
    throw new IntegrityError('repo.json is not valid JSON');
  }
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) {
    throw new IntegrityError('repo.json must be an object');
  }
  const value = raw as Record<string, unknown>;
  onlyKeys(
    value,
    ['format', 'format_version', 'agent_id', 'template_version', 'created_at', 'death_epoch'],
    'repo.json',
  );
  if (value['format'] !== REPO_FORMAT) throw new IntegrityError(`repo.json.format must be "${REPO_FORMAT}"`);
  if (value['format_version'] !== REPO_FORMAT_VERSION) {
    throw new IntegrityError(`repo.json.format_version must be ${REPO_FORMAT_VERSION}`);
  }
  const agentId = assertAgentId(value['agent_id']);
  if (typeof value['template_version'] !== 'string' || value['template_version'].trim() === '') {
    throw new IntegrityError('repo.json.template_version must be a non-empty string');
  }
  const createdAt = assertIso(value['created_at'], 'repo.json.created_at');
  const deathEpoch = value['death_epoch'] ?? 0;
  if (!Number.isSafeInteger(deathEpoch) || (deathEpoch as number) < 0) {
    throw new IntegrityError('repo.json.death_epoch must be a non-negative safe integer');
  }
  return {
    root: absolute,
    record: {
      format: REPO_FORMAT,
      format_version: REPO_FORMAT_VERSION,
      agent_id: agentId,
      template_version: value['template_version'],
      created_at: createdAt,
      death_epoch: deathEpoch as number,
    },
  };
}

export interface InitRepoOptions {
  templateVersion?: string;
  now?: Date;
}

export function initMemoryRepo(root: string, agentId: string, options: InitRepoOptions = {}): RepoRecord {
  const id = assertAgentId(agentId);
  if (lstatOrNull(root)?.isSymbolicLink() === true) {
    throw new SecurityError(`refusing to initialize a repository through a symlink: ${root}`);
  }
  const absolute = ensureRootDir(root);
  if (lstatOrNull(repoPaths(absolute).repo) !== null) {
    throw new ValidationError(`memory repository already exists at ${absolute}`);
  }

  const now = options.now ?? new Date();
  const record: RepoRecord = {
    format: REPO_FORMAT,
    format_version: REPO_FORMAT_VERSION,
    agent_id: id,
    template_version: options.templateVersion ?? DEFAULT_TEMPLATE_VERSION,
    created_at: isoNow(now),
    death_epoch: 0,
  };

  ensureSafeSubdir(absolute, ['contracts'], true);
  ensureSafeSubdir(absolute, ['entries', 'agent'], true);
  ensureSafeSubdir(absolute, ['entries', 'project'], true);
  ensureSafeSubdir(absolute, ['tombstones'], true);
  ensureSafeSubdir(absolute, ['workspace'], true);
  writeExclusive(repoPaths(absolute).strongRules, STRONG_RULES_TEMPLATE);
  writeExclusive(repoPaths(absolute).handbook, HANDBOOK_TEMPLATE);
  writeFileAtomic(absolute, 'repo.json', JSON.stringify(record, null, 2) + '\n');
  writeFileAtomic(
    absolute,
    'index.json',
    JSON.stringify({ version: INDEX_VERSION, updated_at: record.created_at, entries: [] }, null, 2) + '\n',
  );
  return record;
}

function assertEntryPath(meta: EntryMeta, path: string, sourcePath: string): void {
  const expectedPrefix =
    meta.scope === 'agent'
      ? 'entries/agent/'
      : `entries/project/${meta.project}/`;
  if (!path.startsWith(expectedPrefix) || !path.endsWith('.md')) {
    throw new IntegrityError(`${sourcePath}: entry path does not match scope/project`);
  }
  const name = path.slice(expectedPrefix.length);
  if (name.includes('/') || name !== `${meta.id}.md`) {
    throw new IntegrityError(`${sourcePath}: entry filename does not match id`);
  }
}

function walkEntryDir(
  root: string,
  dir: string,
  out: EntryRecord[],
): void {
  if (lstatOrNull(dir) === null) return;
  const directory = lstatSync(dir);
  if (directory.isSymbolicLink()) throw new SecurityError(`refusing to scan linked directory: ${dir}`);
  if (!directory.isDirectory()) throw new SecurityError(`expected an entry directory: ${dir}`);

  for (const name of readdirSync(dir).sort()) {
    if (name.startsWith('.')) continue;
    const filePath = join(dir, name);
    const stat = lstatSync(filePath);
    if (stat.isSymbolicLink()) throw new SecurityError(`refusing to read linked entry: ${filePath}`);
    if (stat.isDirectory()) {
      walkEntryDir(root, filePath, out);
      continue;
    }
    if (!stat.isFile() || !name.endsWith('.md')) continue;
    const relativePath = relative(root, filePath).split(sep).join('/');
    const text = readFileVerified(filePath, `entry ${relativePath}`).toString('utf8');
    const parsed = parseEntryFile(text, relativePath);
    assertEntryPath(parsed.meta, relativePath, relativePath);
    out.push({ meta: parsed.meta, body: parsed.body, path: relativePath, filePath });
  }
}

export function scanEntries(root: string): EntryRecord[] {
  const loaded = loadRepo(root);
  const agentDir = ensureSafeSubdir(loaded.root, ['entries', 'agent'], false);
  const projectDir = ensureSafeSubdir(loaded.root, ['entries', 'project'], false);
  if (agentDir === null || projectDir === null) {
    throw new IntegrityError('entries/agent or entries/project is missing');
  }
  const out: EntryRecord[] = [];
  walkEntryDir(loaded.root, agentDir, out);
  walkEntryDir(loaded.root, projectDir, out);

  const deleted = new Set<string>();
  for (const tombstone of readTombstones(loaded.root)) {
    if (tombstone.agent_id !== loaded.record.agent_id) {
      throw new IntegrityError(`tombstone ${tombstone.id} belongs to another agent`);
    }
    deleted.add(tombstone.id);
  }
  const live = out.filter((entry) => !deleted.has(entry.meta.id));

  const seen = new Set<string>();
  for (const entry of live) {
    if (seen.has(entry.meta.id)) throw new IntegrityError(`duplicate entry id: ${entry.meta.id}`);
    seen.add(entry.meta.id);
  }
  return live.sort((left, right) => left.meta.id.localeCompare(right.meta.id));
}

function rebuildIndexUnlocked(root: string, now = new Date()): IndexFile {
  const loaded = loadRepo(root);
  const entries: IndexEntry[] = scanEntries(loaded.root).map((entry) => ({
    ...entry.meta,
    path: entry.path,
  }));
  const index: IndexFile = {
    version: INDEX_VERSION,
    updated_at: isoNow(now),
    entries,
  };
  writeFileAtomic(loaded.root, 'index.json', JSON.stringify(index, null, 2) + '\n');
  return index;
}

export function rebuildIndex(root: string, now = new Date()): IndexFile {
  return withFileLock(root, () => rebuildIndexUnlocked(root, now));
}

export function readIndex(root: string): IndexFile {
  const loaded = loadRepo(root);
  const path = repoPaths(loaded.root).index;
  if (lstatOrNull(path) === null) throw new NotFoundError('index.json does not exist');
  let raw: unknown;
  try {
    raw = JSON.parse(readFileVerified(path, 'index.json').toString('utf8'));
  } catch {
    throw new IntegrityError('index.json is not valid JSON');
  }
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) {
    throw new IntegrityError('index.json must be an object');
  }
  const value = raw as Record<string, unknown>;
  if (value['version'] !== INDEX_VERSION) {
    throw new IntegrityError(`index.json.version must be ${INDEX_VERSION}`);
  }
  if (typeof value['updated_at'] !== 'string' || Number.isNaN(Date.parse(value['updated_at']))) {
    throw new IntegrityError('index.json.updated_at must be an ISO timestamp');
  }
  if (!Array.isArray(value['entries'])) {
    throw new IntegrityError('index.json.entries must be an array');
  }
  for (const [index, entry] of value['entries'].entries()) {
    if (typeof entry !== 'object' || entry === null || Array.isArray(entry)) {
      throw new IntegrityError(`index.json.entries[${index}] must be an object`);
    }
    const row = entry as Record<string, unknown>;
    for (const field of ['id', 'title', 'summary', 'type', 'scope', 'status', 'path'] as const) {
      if (typeof row[field] !== 'string') {
        throw new IntegrityError(`index.json.entries[${index}].${field} must be a string`);
      }
    }
    if (!ENTRY_TYPES.includes(row['type'] as (typeof ENTRY_TYPES)[number])) {
      throw new IntegrityError(`index.json.entries[${index}].type is invalid`);
    }
    if (!ENTRY_SCOPES.includes(row['scope'] as (typeof ENTRY_SCOPES)[number])) {
      throw new IntegrityError(`index.json.entries[${index}].scope is invalid`);
    }
    if (!ENTRY_STATUSES.includes(row['status'] as (typeof ENTRY_STATUSES)[number])) {
      throw new IntegrityError(`index.json.entries[${index}].status is invalid`);
    }
    if (!ENTRY_IMPORTANCES.includes(row['importance'] as (typeof ENTRY_IMPORTANCES)[number])) {
      throw new IntegrityError(`index.json.entries[${index}].importance is invalid`);
    }
    if (row['project'] !== null && typeof row['project'] !== 'string') {
      throw new IntegrityError(`index.json.entries[${index}].project must be a string or null`);
    }
    if (!Array.isArray(row['tags']) || !row['tags'].every((tag) => typeof tag === 'string')) {
      throw new IntegrityError(`index.json.entries[${index}].tags must be a string array`);
    }
    const path = row['path'];
    if (
      typeof path !== 'string' ||
      !path.startsWith('entries/') ||
      path.includes('..') ||
      path.includes('\\')
    ) {
      throw new IntegrityError(`index.json.entries[${index}].path is invalid`);
    }
  }
  return raw as IndexFile;
}

export interface EntrySearchQuery {
  query?: string;
  tags?: string[];
  scope?: EntryScope;
  project?: string;
  status?: EntryStatus;
  type?: EntryType;
  limit?: number;
}

/**
 * Search the generated index only. It never reads Entry bodies; callers that
 * need details must use `readEntry` with the returned id.
 */
export interface RepoCheckReport {
  valid: boolean;
  entries: number;
  tombstones: number;
  errors: string[];
}

/** Read-only consistency check for the generated index and deletion ledger. */
export function checkRepo(root: string): RepoCheckReport {
  const errors: string[] = [];
  let entries = 0;
  let tombstones = 0;
  try {
    const loaded = loadRepo(root);
    const records = readTombstones(loaded.root);
    tombstones = records.length;
    const deleted = new Set<string>();
    let maxEpoch = loaded.record.death_epoch;
    for (const record of records) {
      if (record.agent_id !== loaded.record.agent_id) errors.push(`tombstone ${record.id} belongs to another agent`);
      if (deleted.has(record.id)) errors.push(`duplicate tombstone ${record.id}`);
      deleted.add(record.id);
      maxEpoch = Math.max(maxEpoch, record.epoch);
      if (lstatOrNull(join(loaded.root, record.path)) !== null) {
        errors.push(`deleted Entry still exists: ${record.path}`);
      }
    }
    if (maxEpoch > loaded.record.death_epoch) errors.push('repo.json.death_epoch is below the tombstone epoch');

    const live = scanEntries(loaded.root);
    entries = live.length;
    const index = readIndex(loaded.root);
    const liveById = new Map(live.map((entry) => [entry.meta.id, entry.path]));
    const indexedById = new Map<string, string>();
    for (const row of index.entries) {
      if (indexedById.has(row.id)) errors.push(`duplicate index id ${row.id}`);
      indexedById.set(row.id, row.path);
      if (deleted.has(row.id)) errors.push(`index contains deleted entry ${row.id}`);
    }
    for (const [id, path] of liveById) {
      if (indexedById.get(id) !== path) errors.push(`Entry is not indexed correctly: ${id}`);
    }
    for (const [id, path] of indexedById) {
      if (liveById.get(id) !== path) errors.push(`index points at missing Entry: ${id} -> ${path}`);
    }
  } catch (error) {
    errors.push(error instanceof Error ? error.message : String(error));
  }
  return { valid: errors.length === 0, entries, tombstones, errors };
}

export function searchEntries(root: string, query: EntrySearchQuery = {}): IndexEntry[] {
  const loaded = loadRepo(root);
  const index = readIndex(loaded.root);
  const deleted = new Set<string>();
  for (const tombstone of readTombstones(loaded.root)) {
    if (tombstone.agent_id !== loaded.record.agent_id) {
      throw new IntegrityError(`tombstone ${tombstone.id} belongs to another agent`);
    }
    deleted.add(tombstone.id);
  }
  const text = query.query?.trim().toLowerCase();
  const tags = (query.tags ?? []).map((tag) => tag.trim().toLowerCase()).filter(Boolean);
  const status = query.status ?? 'active';
  const limit = query.limit ?? 50;
  if (!Number.isInteger(limit) || limit < 1 || limit > 200) {
    throw new ValidationError('search limit must be an integer from 1 to 200');
  }

  const matches = index.entries.filter((entry) => {
    if (deleted.has(entry.id)) return false;
    if (entry.status !== status) return false;
    if (query.scope !== undefined && entry.scope !== query.scope) return false;
    if (query.type !== undefined && entry.type !== query.type) return false;
    if (query.project !== undefined && entry.project !== query.project) return false;
    if (tags.length > 0) {
      const entryTags = new Set(entry.tags.map((tag) => tag.toLowerCase()));
      if (!tags.every((tag) => entryTags.has(tag))) return false;
    }
    if (text === undefined || text === '') return true;
    const haystack = [entry.id, entry.title, entry.summary, ...entry.tags].join('\n').toLowerCase();
    return haystack.includes(text);
  });

  return matches
    .sort((left, right) => {
      const timeOrder = right.updated_at.localeCompare(left.updated_at);
      return timeOrder === 0 ? left.id.localeCompare(right.id) : timeOrder;
    })
    .slice(0, limit)
    .map((entry) => ({ ...entry }));
}

function canonicalEntry(
  meta: EntryMeta,
  body: string,
  label: string,
): { meta: EntryMeta; body: string; text: string } {
  const parsed = parseEntryFile(serializeEntryFile(meta, body), label);
  const text = serializeEntryFile(parsed.meta, parsed.body);
  parseEntryFile(text, label);
  return { meta: parsed.meta, body: parsed.body, text };
}

function buildMeta(input: CreateEntryInput, now: Date): { meta: EntryMeta; body: string; text: string } {
  if (input.scope === 'agent' && input.project !== undefined && input.project !== null) {
    throw new ValidationError('scope "agent" requires project to be omitted or null');
  }
  const meta: EntryMeta = {
    id: input.id ?? newEntryId(now),
    title: input.title,
    summary: input.summary,
    type: input.type,
    scope: input.scope,
    project: input.scope === 'agent' ? null : (input.project ?? null),
    tags: input.tags ?? [],
    status: input.status ?? 'active',
    importance: input.importance ?? 'normal',
    supersedes: input.supersedes ?? [],
    superseded_by: null,
    source: input.source ?? 'conversation',
    created_at: isoNow(now),
    updated_at: isoNow(now),
  };
  return canonicalEntry(meta, input.body, 'new entry');
}

export function createEntry(root: string, input: CreateEntryInput, now = new Date()): EntryRecord {
  return withFileLock(root, () => createEntryUnlocked(root, input, now));
}

function createEntryUnlocked(root: string, input: CreateEntryInput, now: Date): EntryRecord {
  const loaded = loadRepo(root);
  const { meta, body, text } = buildMeta(input, now);
  const deleted = new Set(readTombstones(loaded.root).map((tombstone) => tombstone.id));
  if (deleted.has(meta.id)) {
    throw new ValidationError(`entry id was deleted and cannot be reused: ${meta.id}`);
  }
  let directory: string;
  if (meta.scope === 'project') {
    const project = meta.project;
    if (project === null) throw new ValidationError('project entry requires project');
    const projectDir = ensureSafeSubdir(loaded.root, ['entries', 'project', project], true);
    if (projectDir === null) throw new IntegrityError('project entry directory could not be created');
    directory = projectDir;
  } else {
    const agentDir = ensureSafeSubdir(loaded.root, ['entries', 'agent'], true);
    if (agentDir === null) throw new IntegrityError('agent entry directory could not be created');
    directory = agentDir;
  }
  const filePath = join(directory, `${meta.id}.md`);
  if (lstatOrNull(filePath) !== null) throw new ValidationError(`entry id already exists: ${meta.id}`);
  if (lstatOrNull(tombstonePath(loaded.root, meta.id)) !== null) {
    throw new ValidationError(`entry id was deleted and cannot be reused: ${meta.id}`);
  }
  try {
    writeExclusive(filePath, text);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'EEXIST') {
      throw new ValidationError(`entry id already exists: ${meta.id}`);
    }
    throw error;
  }
  rebuildIndexUnlocked(loaded.root);
  const parsed = parseEntryFile(readFileVerified(filePath, `entry ${meta.id}`).toString('utf8'), meta.id);
  return {
    meta: parsed.meta,
    body: parsed.body,
    path: relative(loaded.root, filePath).split(sep).join('/'),
    filePath,
  };
}

export function readEntry(root: string, id: string): EntryRecord {
  const entry = scanEntries(root).find((candidate) => candidate.meta.id === id);
  if (entry === undefined) throw new NotFoundError(`entry ${id} does not exist in this repository`);
  return entry;
}

export function updateEntry(root: string, id: string, patch: UpdateEntryInput, now = new Date()): EntryRecord {
  return withFileLock(root, () => updateEntryUnlocked(root, id, patch, now));
}

function updateEntryUnlocked(root: string, id: string, patch: UpdateEntryInput, now: Date): EntryRecord {
  const loaded = loadRepo(root);
  const existing = readEntry(loaded.root, id);
  const meta: EntryMeta = {
    ...existing.meta,
    ...(patch.title === undefined ? {} : { title: patch.title }),
    ...(patch.summary === undefined ? {} : { summary: patch.summary }),
    ...(patch.tags === undefined ? {} : { tags: patch.tags }),
    ...(patch.status === undefined ? {} : { status: patch.status }),
    ...(patch.importance === undefined ? {} : { importance: patch.importance }),
    ...(patch.supersedes === undefined ? {} : { supersedes: patch.supersedes }),
    ...(patch.superseded_by === undefined ? {} : { superseded_by: patch.superseded_by }),
    updated_at: isoNow(now),
  };
  const body = patch.body === undefined ? existing.body : patch.body;
  const validated = canonicalEntry(meta, body, existing.path);
  writeFileAtomic(dirname(existing.filePath), basename(existing.filePath), validated.text);
  rebuildIndexUnlocked(loaded.root);
  return { ...existing, meta: validated.meta, body: validated.body, path: existing.path };
}

export function deleteEntry(root: string, id: string, now = new Date()): TombstoneRecord {
  return withFileLock(root, () => {
    const loaded = loadRepo(root);
    const existing = readEntry(loaded.root, id);
    const bytes = readFileVerified(existing.filePath, `entry ${id}`);
    const tombstones = readTombstones(loaded.root);
    const maxEpoch = tombstones.reduce(
      (max, tombstone) => Math.max(max, tombstone.epoch),
      loaded.record.death_epoch,
    );
    if (maxEpoch >= Number.MAX_SAFE_INTEGER) throw new IntegrityError('death epoch is exhausted');
    const epoch = maxEpoch + 1;
    const record = buildTombstone(
      loaded.root,
      loaded.record.agent_id,
      id,
      epoch,
      existing.path,
      bytes,
      now,
    );
    // Tombstone first: a crash after this point leaves a deleted Entry that the
    // next scan will ignore, not a resurrected one.
    writeTombstone(loaded.root, record);
    writeFileAtomic(
      loaded.root,
      'repo.json',
      JSON.stringify({ ...loaded.record, death_epoch: epoch }, null, 2) + '\n',
    );
    deleteEntryFile(loaded.root, record);
    rebuildIndexUnlocked(loaded.root);
    return record;
  });
}

export function gcTombstonedEntries(root: string): string[] {
  return withFileLock(root, () => {
    const loaded = loadRepo(root);
    const removed: string[] = [];
    for (const tombstone of readTombstones(loaded.root)) {
      if (tombstone.agent_id !== loaded.record.agent_id) {
        throw new IntegrityError(`tombstone ${tombstone.id} belongs to another agent`);
      }
      const filePath = join(loaded.root, tombstone.path);
      if (lstatOrNull(filePath) === null) continue;
      const bytes = readFileVerified(filePath, `entry ${tombstone.id}`);
      if (bytes.length !== tombstone.bytes || sha256(bytes) !== tombstone.sha256) {
        throw new IntegrityError(`refusing to remove changed deleted Entry: ${tombstone.id}`);
      }
      unlinkSync(filePath);
      removed.push(tombstone.id);
    }
    if (removed.length > 0) rebuildIndexUnlocked(loaded.root);
    return removed;
  });
}

export function archiveEntry(root: string, id: string, now = new Date()): EntryRecord {
  return withFileLock(root, () => archiveEntryUnlocked(root, id, now));
}

function archiveEntryUnlocked(root: string, id: string, now: Date): EntryRecord {
  const existing = readEntry(root, id);
  if (existing.meta.status === 'superseded') {
    throw new ValidationError(`entry ${id} is superseded; archive is not applicable`);
  }
  if (existing.meta.status === 'archived') return existing;
  return updateEntryUnlocked(root, id, { status: 'archived' }, now);
}

/**
 * Mark `oldId` superseded by `newId`.
 *
 * This is two file writes, not a distributed transaction. It validates both
 * entries first and is idempotent for the same pair; a filesystem failure can
 * still leave one side updated, which the next rebuild will expose.
 */
export function supersedeEntry(
  root: string,
  oldId: string,
  newId: string,
  now = new Date(),
): { old: EntryRecord; next: EntryRecord } {
  return withFileLock(root, () => supersedeEntryUnlocked(root, oldId, newId, now));
}

function supersedeEntryUnlocked(
  root: string,
  oldId: string,
  newId: string,
  now: Date,
): { old: EntryRecord; next: EntryRecord } {
  if (oldId === newId) throw new ValidationError('an entry cannot supersede itself');
  const old = readEntry(root, oldId);
  const next = readEntry(root, newId);
  if (old.meta.superseded_by !== null && old.meta.superseded_by !== newId) {
    throw new ValidationError(`entry ${oldId} is already superseded by ${old.meta.superseded_by}`);
  }
  if (next.meta.status === 'superseded') {
    throw new ValidationError(`entry ${newId} is itself superseded`);
  }
  if (old.meta.status === 'superseded' && old.meta.superseded_by === newId) {
    return { old, next };
  }

  const updatedNext = updateEntryUnlocked(
    root,
    newId,
    {
      supersedes: next.meta.supersedes.includes(oldId)
        ? next.meta.supersedes
        : [...next.meta.supersedes, oldId],
    },
    now,
  );
  const updatedOld = updateEntryUnlocked(
    root,
    oldId,
    { status: 'superseded', superseded_by: newId },
    now,
  );
  return { old: updatedOld, next: updatedNext };
}

/**
 * Derived, rebuildable index.
 *
 * Never a source of truth: it is produced by scanning the Markdown files and it
 * records each file's sha256 so staleness is detectable. Deleting `index.json`
 * is always safe.
 */

import { existsSync } from 'node:fs';
import { relative } from 'node:path';
import { agentIndexPath } from '../core/paths.ts';
import { readFileVerified, writeFileAtomic } from '../core/fs-safe.ts';
import type { IndexEntry, MemoryIndex, MemoryRecord } from '../core/memory-types.ts';
import type { LocalMemoryStore } from '../storage/local-store.ts';

function toIndexPath(store: LocalMemoryStore, filePath: string): string {
  return relative(store.root, filePath).replace(/\\/g, '/');
}

/** Scan every trustworthy memory file and rewrite `index.json` atomically. */
export function rebuildIndex(store: LocalMemoryStore): MemoryIndex {
  // A scan that hits a filesystem error throws here, before anything is
  // written: the previous index stays untouched rather than being replaced by
  // a partial view of the store.
  return writeIndex(store, store.scan().records);
}

/** Build and persist an index from records that were already scanned. */
export function writeIndex(
  store: LocalMemoryStore,
  records: readonly MemoryRecord[],
): MemoryIndex {
  const entries: IndexEntry[] = records.map((record) => ({
    id: record.meta.id,
    kind: record.meta.kind,
    title: record.meta.title,
    sourceId: record.meta.sourceId,
    eventTime: record.meta.eventTime,
    recordedAt: record.meta.recordedAt,
    sha256: record.digest,
    path: toIndexPath(store, record.filePath),
  }));

  const index: MemoryIndex = {
    version: 1,
    agentId: store.agentId,
    generatedAt: new Date().toISOString(),
    entries,
  };

  const dir = store.agentDirPath();
  writeFileAtomic(dir, 'index.json', `${JSON.stringify(index, null, 2)}\n`);
  return index;
}

export function loadIndex(store: LocalMemoryStore): MemoryIndex | null {
  const file = agentIndexPath(store.root, store.agentId);
  if (!existsSync(file)) return null;

  // Read errors (EACCES, EBUSY) must stay visible: they are an environment
  // problem, not a stale cache. Only malformed content is treated as stale.
  const text = readFileVerified(file, 'index file').toString('utf8');

  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch {
    // Truncated or hand-edited JSON: the Markdown files are the source of truth.
    return null;
  }

  if (typeof raw !== 'object' || raw === null) return null;
  const index = raw as MemoryIndex;
  if (index.version !== 1 || index.agentId !== store.agentId || !Array.isArray(index.entries)) {
    return null;
  }
  const entriesAreSound = index.entries.every(
    (entry) =>
      typeof entry === 'object' &&
      entry !== null &&
      typeof entry.id === 'string' &&
      typeof entry.sha256 === 'string' &&
      typeof entry.path === 'string',
  );
  return entriesAreSound ? index : null;
}

/**
 * An index is fresh only when it agrees with the files on disk **in every field
 * it caches**. Checking just the body hash would let a hand-edited `title` or
 * `kind` survive as "fresh" and be served by search.
 */
export function indexIsFresh(store: LocalMemoryStore, index: MemoryIndex): boolean {
  const records = store.scan().records;
  if (records.length !== index.entries.length) return false;
  const byId = new Map(index.entries.map((entry) => [entry.id, entry]));

  return records.every((record) => {
    const entry = byId.get(record.meta.id);
    if (!entry) return false;
    return (
      entry.sha256 === record.digest &&
      entry.title === record.meta.title &&
      entry.kind === record.meta.kind &&
      entry.sourceId === record.meta.sourceId &&
      entry.eventTime === record.meta.eventTime &&
      entry.recordedAt === record.meta.recordedAt &&
      entry.path === toIndexPath(store, record.filePath)
    );
  });
}

/** Load a fresh index, or rebuild one. */
export function ensureIndex(store: LocalMemoryStore): MemoryIndex {
  const existing = loadIndex(store);
  if (existing && indexIsFresh(store, existing)) return existing;
  return rebuildIndex(store);
}

/**
 * Keyword search over the index. Deliberately dumb: case-insensitive substring
 * over title/source/kind. Semantic recall is out of scope until real misses show up.
 */
export function searchIndex(index: MemoryIndex, query: string): IndexEntry[] {
  const needle = query.trim().toLowerCase();
  if (needle === '') return [];
  return index.entries.filter((entry) =>
    [entry.title, entry.sourceId, entry.kind].join(' ').toLowerCase().includes(needle),
  );
}

export interface SearchHit {
  entry: IndexEntry;
  /** Whether the keyword was found in metadata or in the body text. */
  matchedIn: 'meta' | 'body';
  /** A short window around the body match, for the CLI. Empty for meta hits. */
  excerpt: string;
}

function excerptAround(body: string, needle: string, radius = 40): string {
  const index = body.toLowerCase().indexOf(needle);
  if (index < 0) return '';
  const start = Math.max(0, index - radius);
  const end = Math.min(body.length, index + needle.length + radius);
  const prefix = start > 0 ? '…' : '';
  const suffix = end < body.length ? '…' : '';
  return `${prefix}${body.slice(start, end).replace(/\s+/g, ' ')}${suffix}`;
}

/**
 * Search metadata first, then body text.
 *
 * Body matching reads each memory file, so cost is O(files) per query. That is
 * acceptable for a personal store (hundreds of cards); it is the honest tradeoff
 * for not maintaining a full-text index yet. Revisit if a real store gets slow.
 */
export function searchStore(store: LocalMemoryStore, query: string): SearchHit[] {
  const needle = query.trim().toLowerCase();
  if (needle === '') return [];

  const hits: SearchHit[] = [];
  for (const entry of ensureIndex(store).entries) {
    const record = store.read(entry.id);
    const metaText = [record.meta.title, record.meta.sourceId, record.meta.kind, ...record.meta.tags]
      .join(' ')
      .toLowerCase();
    if (metaText.includes(needle)) {
      hits.push({ entry, matchedIn: 'meta', excerpt: '' });
      continue;
    }
    if (record.body.toLowerCase().includes(needle)) {
      hits.push({ entry, matchedIn: 'body', excerpt: excerptAround(record.body, needle) });
    }
  }
  return hits;
}

export function summarizeIndex(index: MemoryIndex): string {
  const byKind = new Map<string, number>();
  for (const entry of index.entries) {
    byKind.set(entry.kind, (byKind.get(entry.kind) ?? 0) + 1);
  }
  const parts = [...byKind.entries()].sort().map(([kind, count]) => `${kind}=${count}`);
  const suffix = parts.length ? ` (${parts.join(', ')})` : '';
  return `agent=${index.agentId} entries=${index.entries.length}${suffix}`;
}

/**
 * Derived, rebuildable index.
 *
 * Never a source of truth: it is produced by scanning the Markdown files and it
 * records each file's sha256 so staleness is detectable. Deleting `index.json`
 * is always safe.
 */

import { existsSync } from 'node:fs';
import { join, relative } from 'node:path';
import { IntegrityError } from '../core/errors.ts';
import { agentIndexPath } from '../core/paths.ts';
import { readFileVerified, syncDirectory, writeFileAtomic } from '../core/fs-safe.ts';
import type { IndexEntry, MemoryIndex, MemoryIndexV2, MemoryRecord, MemoryStatus } from '../core/memory-types.ts';
import { kindOf, personaIdOf, sourceRefsOf, statusOf } from '../core/meta.ts';
import type { LocalMemoryStore } from '../storage/local-store.ts';
import type { ScanResult } from '../storage/scan.ts';
import { readTombstoneSource } from '../storage/tombstone-ledger.ts';
import { readJournalFileAny } from '../storage/deletion-journal-v2.ts';
import { buildIndexV2, highWaterFromLedger, parseIndexV2, writeIndexV2 } from './index-v2.ts';

function sameRefs(left: readonly string[], right: readonly string[]): boolean {
  return left.length === right.length && left.every((value, index) => value === right[index]);
}

function toIndexPath(store: LocalMemoryStore, filePath: string): string {
  return relative(store.root, filePath).replace(/\\/g, '/');
}

/** Scan every trustworthy memory file and rewrite `index.json` atomically. */
export function rebuildIndex(store: LocalMemoryStore): MemoryIndex {
  // A scan that hits a filesystem error throws here, before anything is
  // written: the previous index stays untouched rather than being replaced by
  // a partial view of the store.
  const scan = store.scan();
  assertNoIntegrityIssues(scan);
  return writeIndex(store, scan.records);
}

function hasIntegrityIssues(scan: ScanResult): boolean {
  return scan.issues.some((issue) => issue.severity === 'integrity');
}

/**
 * Refuse to persist an index built from a scan that could not verify some cards.
 * The previous index stays byte-for-byte intact; the caller learns which files
 * were untrusted from the error's `details`.
 */
function assertNoIntegrityIssues(scan: ScanResult): void {
  const bad = scan.issues.filter((issue) => issue.severity === 'integrity');
  if (bad.length === 0) return;
  throw new IntegrityError(
    `refusing to write an index from an incomplete scan: ${bad.length} card(s) could not be ` +
      'verified, so the previous index was left unchanged',
    bad.map((issue) => `${issue.file}: ${issue.reason}`),
  );
}

/** Build and persist an index from records that were already scanned. */
function buildIndex(store: LocalMemoryStore, records: readonly MemoryRecord[]): MemoryIndex {
  const entries: IndexEntry[] = records.map((record) => ({
    id: record.meta.id,
    ...(personaIdOf(record.meta) === undefined ? {} : { personaId: personaIdOf(record.meta) }),
    kind: kindOf(record.meta),
    title: record.meta.title,
    sourceRefs: sourceRefsOf(record.meta),
    eventTime: record.meta.eventTime,
    recordedAt: record.meta.recordedAt,
    status: statusOf(record.meta),
    sha256: record.digest,
    path: toIndexPath(store, record.filePath),
  }));

  return {
    version: 1,
    agentId: store.agentId,
    generatedAt: new Date().toISOString(),
    entries,
  };
}


/**
 * V2 rebuild for a store with no v2 pending transaction.
 *
 * The high-water comes from the full validated Tombstone ledger, never from an
 * old v1 index. This function does not recover a pending delete; callers must
 * check v2 pending evidence before invoking it.
 */
export function rebuildIndexV2(store: LocalMemoryStore): MemoryIndexV2 {
  const journal = readJournalFileAny(
    join(store.agentDirPath(), 'deletion-journal.json'),
    store.agentId,
    store.fsOps,
  );
  if (journal !== null && journal.kind === 'v2' && journal.value.records.length > 0) {
    throw new IntegrityError(
      'refusing to rebuild index while a v2 deletion transaction is pending; recovery is not implemented in 1b-3',
    );
  }
  const scan = store.scan();
  assertNoIntegrityIssues(scan);
  const source = readTombstoneSource(store.root, store.fsOps);
  const highWater = highWaterFromLedger(source.ledger, store.agentId);
  const existing = loadIndex(store);
  if (existing !== null && existing.version === 2) {
    if (
      existing.deletion_commit_seq !== highWater.seq ||
      existing.last_committed_transaction_id !== highWater.lastTxid
    ) {
      throw new IntegrityError(
        'index v2 high-water conflicts with the Tombstone ledger; refusing to guess which is newer',
      );
    }
  }
  return writeIndexV2(store, buildIndexV2(store, scan.records, highWater));
}

export function writeIndex(
  store: LocalMemoryStore,
  records: readonly MemoryRecord[],
): MemoryIndex {
  const index = buildIndex(store, records);
  const dir = store.agentDirPath();
  // Index writes go through the same seam as the cards, so a service-level
  // fault injection can prove the atomic-replace path really is the one used.
  writeFileAtomic(dir, 'index.json', `${JSON.stringify(index, null, 2)}\n`, store.fsOps);
  syncDirectory(store.fsOps, dir);
  return index;
}

export function loadIndex(store: LocalMemoryStore): MemoryIndex | null {
  const file = agentIndexPath(store.root, store.agentId);
  if (!existsSync(file)) return null;

  // Read errors (EACCES, EBUSY) must stay visible: they are an environment
  // problem, not a stale cache. Only malformed content is treated as stale.
  const text = readFileVerified(file, 'index file', store.fsOps).toString('utf8');

  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch {
    // Truncated or hand-edited JSON: the Markdown files are the source of truth.
    return null;
  }

  if (typeof raw !== 'object' || raw === null) return null;
  const version = (raw as { version?: unknown }).version;
  if (version === 2) {
    try {
      return parseIndexV2(text, store.agentId);
    } catch {
      return null;
    }
  }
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
 *
 * A store with integrity issues is never fresh: the scan could not prove what
 * some of the cards are, so neither the old index nor a new one may be trusted.
 */
export function indexIsFresh(store: LocalMemoryStore, index: MemoryIndex): boolean {
  const scan = store.scan();
  if (hasIntegrityIssues(scan)) return false;
  return matchesScan(store, scan.records, index);
}

function matchesScan(
  store: LocalMemoryStore,
  records: readonly MemoryRecord[],
  index: MemoryIndex,
): boolean {
  if (records.length !== index.entries.length) return false;
  const byId = new Map(index.entries.map((entry) => [entry.id, entry]));

  return records.every((record) => {
    const entry = byId.get(record.meta.id);
    if (!entry) return false;
    return (
      entry.sha256 === record.digest &&
      entry.title === record.meta.title &&
      entry.personaId === personaIdOf(record.meta) &&
      entry.kind === kindOf(record.meta) &&
      sameRefs(entry.sourceRefs, sourceRefsOf(record.meta)) &&
      entry.status === statusOf(record.meta) &&
      entry.eventTime === record.meta.eventTime &&
      entry.recordedAt === record.meta.recordedAt &&
      entry.path === toIndexPath(store, record.filePath)
    );
  });
}

/**
 * Load a fresh index, or rebuild one — but never rebuild from a scan that found
 * integrity problems. In that case the old index file is left untouched and the
 * caller gets an `IntegrityError` listing what could not be trusted.
 */
export function ensureIndex(store: LocalMemoryStore, persist = true): MemoryIndex {
  const scan = store.scan();
  const existing = loadIndex(store);
  if (!hasIntegrityIssues(scan) && existing && matchesScan(store, scan.records, existing)) {
    return existing;
  }
  assertNoIntegrityIssues(scan);
  return persist ? writeIndex(store, scan.records) : buildIndex(store, scan.records);
}

/**
 * Keyword search over the index. Deliberately dumb: case-insensitive substring
 * over title/source/kind. Semantic recall is out of scope until real misses show up.
 */
export interface SearchOptions {
  /** Explicit management view: include archived entries behind active/superseded. */
  includeArchived?: boolean;
}

function statusRank(status: MemoryStatus): number {
  if (status === 'active') return 0;
  if (status === 'superseded') return 1;
  return 2;
}

function recallable<T extends { status: MemoryStatus }>(entries: readonly T[], options: SearchOptions): T[] {
  const visible = options.includeArchived
    ? [...entries]
    : entries.filter((entry) => entry.status !== 'archived');
  return visible.sort((left, right) => statusRank(left.status) - statusRank(right.status));
}

export function searchIndex(
  index: MemoryIndex,
  query: string,
  options: SearchOptions = {},
): IndexEntry[] {
  const needle = query.trim().toLowerCase();
  if (needle === '') return [];
  const matches = index.entries.filter((entry) =>
    [entry.title, entry.sourceRefs.join(' '), entry.kind].join(' ').toLowerCase().includes(needle),
  );
  return recallable(matches, options);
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
export function searchStore(
  store: LocalMemoryStore,
  query: string,
  options: SearchOptions = {},
  persistIndex = true,
): SearchHit[] {
  const needle = query.trim().toLowerCase();
  if (needle === '') return [];

  const hits: SearchHit[] = [];
  for (const entry of recallable(ensureIndex(store, persistIndex).entries, options)) {
    const record = store.read(entry.id);
    const metaText = [
      record.meta.title,
      sourceRefsOf(record.meta).join(' '),
      kindOf(record.meta),
      ...record.meta.tags,
    ]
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

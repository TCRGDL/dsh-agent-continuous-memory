/**
 * The memory service: the only thing the outside world should talk to.
 *
 * It validates input, allocates ids, and coordinates storage + index + policy.
 * It knows nothing about DSH, the CLI, or any host runtime — that keeps the
 * memory logic portable when the integration layer changes.
 *
 * Authorization is re-read from disk on every egress decision. Caching it would
 * mean a revoked permission keeps working until the process restarts, which is
 * exactly the failure mode a permission switch must not have.
 */

import { randomBytes } from 'node:crypto';
import { join } from 'node:path';
import {
  DurabilityLimitedError,
  IntegrityError,
  LockError,
  PartialCommitError,
  PolicyError,
  RecoveryIncompleteError,
  SecurityError,
  UntrustedFileError,
  ValidationError,
} from './errors.ts';
import {
  loadPolicy,
  requireCloudContext,
  requireCrossAgentShare,
  requireRawConversationEgress,
} from './access-policy.ts';
import { rollbackOrReport } from './write-safety.ts';
import { projectMemory } from './memory-view.ts';
import type { MemoryView } from './memory-view.ts';
import {
  readDeletionJournal,
  recoverDeletions,
} from '../storage/deletion.ts';
import { deleteMemoryV2, deletionJournalPath } from '../storage/deletion-v2.ts';
import { migrateJournalV1 } from '../storage/deletion-journal-migrate.ts';
import { executeDeletionRecovery } from '../storage/deletion-recovery-v2.ts';
import { readJournalFileAny } from '../storage/deletion-journal-v2.ts';
import type { DeletionRecord, RecoveryReport } from '../storage/deletion.ts';
import { fileIdentity } from './fs-safe.ts';
import type { AgentLock } from './lock.ts';
import type { FileIdentity } from './fs-safe.ts';
import type { FsOpsV1b } from './fsops.ts';
import { writeCardStatus } from '../storage/card-update.ts';
import { issueStoreWriteCapability } from '../storage/write-authorization.ts';
import { contentClassOf, statusOf } from './meta.ts';
import { normalizeCreateInput } from './create-input.ts';
import { assertTrustedSession, createTrustedSession } from './trusted-session.ts';
import type { TrustedSession } from './trusted-session.ts';
import type {
  CreateMemoryInput,
  MemoryIndex,
  MemoryRecord,
  Policy,
  MemoryStatus,
  StoredMeta,
  V1Meta,
  V2Meta,
} from './memory-types.ts';
export interface ListOptions {
  includeArchived?: boolean;
}

export interface SearchOptions {
  includeArchived?: boolean;
}

function statusRank(status: MemoryStatus): number {
  if (status === 'active') return 0;
  if (status === 'superseded') return 1;
  return 2;
}

/** Default recall: hide archived, and keep active ahead of superseded. */
function filterRecall<T extends MemoryRecord>(records: T[], options: ListOptions): T[] {
  const visible = options.includeArchived
    ? [...records]
    : records.filter((record) => statusOf(record.meta) !== 'archived');
  return visible.sort((left, right) => statusRank(statusOf(left.meta)) - statusRank(statusOf(right.meta)));
}
import { LocalMemoryStore } from '../storage/local-store.ts';
import type { StoreIssue } from '../storage/local-store.ts';
import { rebuildIndex, searchStore } from '../indexing/indexer.ts';
import type { SearchHit } from '../indexing/indexer.ts';

const MAX_TITLE = 200;
const MAX_SOURCE_ID = 128;
const MAX_TAGS = 16;
const MAX_TAG = 48;
/** 64 Ki characters ≈ 64–192 KiB of UTF-8; enough for a long narrative card. */
const MAX_BODY_CHARS = 64 * 1024;

/** Test-only seam for the legacy v1 maintenance path; not a public API. */
export const LEGACY_MAINTENANCE = Symbol('agentmemory-legacy-maintenance');

export interface MemoryServiceOptions {
  /** Memory root; defaults to `AGENT_MEMORY_ROOT` or `~/AgentMemory`. */
  root?: string;
  agentId: string;
  /** Filesystem seam (stage 1a-4); tests inject faults, production omits it. */
  fsOps?: FsOpsV1b;
  /** Trusted host binding; required for v2 creation and updates. */
  trustedSession?: TrustedSession;
  /** Root lock acquired by the host/CLI; required for every write. */
  lock?: AgentLock;
  /** Explicit local v1 maintenance; tests only, never set by the model path. */
  [LEGACY_MAINTENANCE]?: true;
}

function pad(value: number, width = 2): string {
  return String(value).padStart(width, '0');
}

/** `YYYYMMDD-HHMMSS` in UTC, the prefix used by every memory id. */
export function timestampPrefix(at: Date): string {
  const date = `${at.getUTCFullYear()}${pad(at.getUTCMonth() + 1)}${pad(at.getUTCDate())}`;
  const time = `${pad(at.getUTCHours())}${pad(at.getUTCMinutes())}${pad(at.getUTCSeconds())}`;
  return `${date}-${time}`;
}

function assertSingleLine(value: unknown, field: string, max: number): string {
  if (typeof value !== 'string') throw new ValidationError(`${field} must be a string`);
  const trimmed = value.trim();
  if (trimmed === '') throw new ValidationError(`${field} must not be empty`);
  if (trimmed.length > max) throw new ValidationError(`${field} is longer than ${max} characters`);
  if (/[\r\n]/.test(trimmed)) throw new ValidationError(`${field} must be a single line`);
  return trimmed;
}

export interface PendingDeletion {
  txid: string;
  memoryId: string;
  phase: string;
}

export class MemoryService {
  readonly agentId: string;
  readonly root: string;
  readonly store: LocalMemoryStore;
  private readonly trustedSession: TrustedSession | null;
  private readonly legacyMaintenance: boolean;
  private readonly writeLock: AgentLock | null;

  constructor(options: MemoryServiceOptions) {
    this.trustedSession = options.trustedSession ?? null;
    this.writeLock = options.lock ?? null;
    if (this.trustedSession !== null) assertTrustedSession(this.trustedSession);
    if (this.trustedSession !== null && this.trustedSession.agentId !== options.agentId) {
      throw new ValidationError('trusted session agent does not match this memory service');
    }
    this.legacyMaintenance = options[LEGACY_MAINTENANCE] === true;
    this.store = new LocalMemoryStore(options.root, options.agentId, {
      ...(options.fsOps === undefined ? {} : { fsOps: options.fsOps }),
    });
    this.agentId = this.store.agentId;
    this.root = this.store.root;
  }

  /** Current switches, read fresh from disk on every call. */
  get currentPolicy(): Policy {
    return loadPolicy(this.root);
  }

  /**
   * Run startup recovery and fail closed while anything is unresolved.
   *
   * Called at the start of every public operation, and deliberately not cached:
   * a deletion that failed halfway leaves a journal record, and the next call
   * must see it instead of a memoized "all clear".
   */
  private assertWriteLock(): void {
    if (this.writeLock === null) {
      throw new LockError(
        'memory writes require the root AgentLock; acquire it in the host and pass the same handle to MemoryService',
      );
    }
    this.writeLock.assertHeldFor(this.root);
  }

  private canWriteUnderLock(): boolean {
    if (this.writeLock === null) return false;
    try {
      this.writeLock.assertHeldFor(this.root);
      return true;
    } catch {
      return false;
    }
  }

  private ensureRecovered(): RecoveryReport {
    const journal = readJournalFileAny(
      deletionJournalPath(this.store),
      this.store.agentId,
      this.store.fsOps,
    );
    if (journal !== null && journal.kind === 'v2') {
      if (journal.value.records.length === 0) {
        return { restored: [], purged: [], cleared: [], needsAttention: [] };
      }
      if (!this.canWriteUnderLock()) {
        throw new RecoveryIncompleteError(
          'pending v2 deletion transaction(s) require root-lock recovery',
          journal.value.records.map((record) => `${record.memory_id}: ${record.phase}`),
        );
      }
      return this.recoverV2();
    }
    const pending = readDeletionJournal(this.store);
    if (pending.length === 0) {
      return { restored: [], purged: [], cleared: [], needsAttention: [] };
    }
    if (!this.canWriteUnderLock()) {
      throw new RecoveryIncompleteError(
        'pending deletion transaction(s) require root-lock recovery; acquire the AgentLock and call recoverDeletions()',
        pending.map((record) => `${record.memoryId}: ${record.phase}`),
      );
    }
    const report = recoverDeletions(this.store);

    if (report.needsAttention.length > 0) {
      throw new RecoveryIncompleteError(
        `recovery left ${report.needsAttention.length} unresolved deletion item(s); ` +
          'memory operations are blocked until the journal is resolved',
        report.needsAttention,
      );
    }
    return report;
  }

  init(): RecoveryReport {
    this.assertWriteLock();
    this.store.init();
    return this.ensureRecovered();
  }

  create(input: CreateMemoryInput): MemoryRecord {
    this.assertWriteLock();
    this.ensureRecovered();
    const title = assertSingleLine(input.title, 'title', MAX_TITLE);
    const body = typeof input.body === 'string' ? input.body.replace(/\r\n/g, '\n').trim() : '';
    if (body === '') throw new ValidationError('body must not be empty');
    if (body.length > MAX_BODY_CHARS) {
      throw new ValidationError(`body is longer than ${MAX_BODY_CHARS} characters`);
    }

    if (input.contentClass !== 'distilled' && input.contentClass !== 'raw' && input.contentClass !== 'raw_conversation') {
      throw new ValidationError(
        'contentClass is required: pass "raw_conversation" (or the legacy "raw") for verbatim ' +
          'conversation, or "distilled" for a summary. It is not defaulted, because guessing ' +
          '"distilled" would let raw dialogue bypass its own switch.',
      );
    }

    // Translate legacy input kinds here; the write path below only sees v1 values.
    const normalized = normalizeCreateInput(input);

    const tags = (input.tags ?? []).map((tag) => assertSingleLine(tag, 'tag', MAX_TAG));
    if (tags.length > MAX_TAGS) throw new ValidationError(`at most ${MAX_TAGS} tags are allowed`);

    const sourceRefs = normalized.sourceRefs.map((ref) =>
      assertSingleLine(ref, 'source_ref', MAX_SOURCE_ID),
    );
    const supersedes = normalized.supersedes.map((id) => assertSingleLine(id, 'supersedes', MAX_SOURCE_ID));

    let eventTime: string | null = null;
    if (input.eventTime !== undefined && input.eventTime !== null) {
      const parsed = new Date(input.eventTime);
      if (Number.isNaN(parsed.getTime())) {
        throw new ValidationError(`event_time is not a valid timestamp: ${input.eventTime}`);
      }
      eventTime = parsed.toISOString();
    }

    const now = input.recordedAt ?? new Date();

    // Refuse before writing anything: a store whose card set cannot be verified
    // must not receive new data, and a filesystem error here aborts too.
    this.assertStoreHealthy();

    const personaId = (() => {
      if (this.trustedSession !== null) {
        return createTrustedSession({
          root: this.root,
          agentId: this.agentId,
          personaId: this.trustedSession.personaId,
          sessionId: this.trustedSession.sessionId,
        }).personaId;
      }
      if (this.legacyMaintenance) return null;
      throw new SecurityError(
        'creating a memory card requires a trusted persona session; ' +
          'the model path cannot supply or infer one, and v1 fallback is disabled',
      );
    })();

    for (let attempt = 0; attempt < 8; attempt += 1) {
      const suffix = randomBytes(3).toString('hex').slice(0, 6);
      const id = `mem-${timestampPrefix(now)}-${suffix}`;
      const common = {
        id,
        agentId: this.agentId,
        kind: normalized.kind,
        origin: normalized.origin,
        contentClass: normalized.contentClass,
        classifiedBy: normalized.classifiedBy,
        certainty: normalized.certainty,
        sourceRefs,
        status: normalized.status,
        supersedes,
        sensitivity: normalized.sensitivity,
        title,
        eventTime,
        recordedAt: now.toISOString(),
        tags: [...tags, ...normalized.tags.filter((tag) => !tags.includes(tag))],
      };
      const meta: StoredMeta = personaId === null
        ? { schemaVersion: 1, ...common }
        : { schemaVersion: 2, personaId, ...common };

      let written: { filePath: string; identity: FileIdentity | null };
      try {
        written = this.store.write(meta, body, issueStoreWriteCapability(this.store, this.root, this.agentId));
      } catch (error) {
        // A collision is a retry, not an error: ids are exclusive-created.
        if ((error as NodeJS.ErrnoException).code === 'EEXIST') continue;
        throw error;
      }

      try {
        // Read back so the returned record carries the digest of what is on disk.
        const record = this.store.read(id);
        rebuildIndex(this.store);
        return record;
      } catch (error) {
        // Either remove exactly the card we just created (keeping the old
        // index), or report that disk and index now disagree.
        rollbackOrReport(written.filePath, written.identity, id, error);
      }
    }

    throw new ValidationError('could not allocate a unique memory id');
  }

  read(memoryId: string): MemoryRecord {
    this.ensureRecovered();
    return this.store.read(memoryId);
  }

  list(options: ListOptions = {}): MemoryRecord[] {
    this.ensureRecovered();
    return filterRecall(this.store.list(), options);
  }

  /** Read one card projected onto the v0.9 contract. Never writes to disk. */
  readView(memoryId: string): MemoryView {
    return projectMemory(this.read(memoryId));
  }

  /** All cards projected onto the v0.9 contract. Never writes to disk. */
  listViews(options: ListOptions = {}): MemoryView[] {
    // Pass the options through: filtering twice cannot bring back a card that
    // the inner call already dropped (includeArchived would silently do nothing).
    return this.list(options).map(projectMemory);
  }

  /**
   * Archive one v1 card: it stays on disk and in the index but leaves the
   * default recall paths. Only `active -> archived` is supported; legacy and
   * superseded cards are refused rather than silently rewritten.
   */
  archive(memoryId: string): MemoryRecord {
    return this.setStatus(memoryId, 'archived');
  }

  /** Undo `archive()`: `archived -> active`. */
  unarchive(memoryId: string): MemoryRecord {
    return this.setStatus(memoryId, 'active');
  }

  private setStatus(memoryId: string, next: 'archived' | 'active'): MemoryRecord {
    this.assertWriteLock();
    this.ensureRecovered();
    // A store that cannot be verified must not receive an in-place rewrite.
    this.assertStoreHealthy();

    const record = this.store.read(memoryId);
    if (record.meta.schemaVersion === 0) {
      throw new ValidationError(
        `card ${memoryId} is a legacy card; legacy cards are read-only and cannot be ` +
          `${next === 'archived' ? 'archived' : 'unarchived'}`,
      );
    }
    if (record.meta.schemaVersion === 2) {
      if (this.trustedSession === null) {
        throw new SecurityError(
          `changing the status of v2 card ${memoryId} requires a trusted persona session`,
        );
      }
      createTrustedSession({
        root: this.root,
        agentId: this.agentId,
        personaId: this.trustedSession.personaId,
        sessionId: this.trustedSession.sessionId,
      });
    } else if (this.trustedSession === null && !this.legacyMaintenance) {
      throw new SecurityError(
        `changing the status of v1 card ${memoryId} requires a trusted session or an ` +
          'explicit local legacy-maintenance authorization',
      );
    }

    const current = record.meta.status;
    if (current === next) return record; // idempotent: no rewrite, same bytes
    if (current === 'superseded') {
      throw new ValidationError(
        `card ${memoryId} is superseded; 1a-3 does not archive or unarchive superseded cards`,
      );
    }

    const identity = fileIdentity(record.filePath);
    if (identity === null) {
      throw new UntrustedFileError(`card ${memoryId} disappeared before its status could change`);
    }

    writeCardStatus(record, next, identity);

    const updated = this.store.read(memoryId);
    try {
      rebuildIndex(this.store);
    } catch {
      // The card is really archived now. Rolling it back would be a second
      // unverified write; report the split state and let ensureIndex rebuild.
      throw new PartialCommitError(
        `status of ${memoryId} is now "${next}", but the index could not be refreshed; ` +
          'the card keeps the new status and the next search rebuilds the index',
        memoryId,
      );
    }
    return updated;
  }

  /**
   * Diagnostic escape hatch: this one deliberately does NOT run the recovery
   * gate, so an operator can inspect a blocked store. It only reports issue
   * metadata — never memory bodies — and performs no writes.
   */
  diagnostics(): StoreIssue[] {
    return this.store.scan().issues;
  }

  remove(memoryId: string): void {
    this.assertWriteLock();
    migrateJournalV1(this.store);
    this.ensureRecovered();
    // Deleting first and failing to rebuild afterwards would leave a card gone
    // while the old index still lists it.
    this.assertStoreHealthy();
    // Verify ownership and existence before anything moves.
    this.store.read(memoryId);

    deleteMemoryV2(this.store, memoryId);
  }

  /** Every non-terminal deletion, including v2 phases; never projects v2 as legacy. */
  pendingDeletions(): PendingDeletion[] {
    const journal = readJournalFileAny(
      join(this.store.agentDirPath(), 'deletion-journal.json'),
      this.store.agentId,
      this.store.fsOps,
    );
    if (journal === null) return [];
    if (journal.kind === 'v2') {
      return journal.value.records.map((record) => ({
        txid: record.txid,
        memoryId: record.memory_id,
        phase: record.phase,
      }));
    }
    return journal.records.map((record) => {
      const value = record as { txid?: unknown; memoryId?: unknown; phase?: unknown };
      return {
        txid: typeof value.txid === 'string' ? value.txid : '',
        memoryId: typeof value.memoryId === 'string' ? value.memoryId : '',
        phase: typeof value.phase === 'string' ? value.phase : 'unknown',
      };
    });
  }

  /** Finish or roll back deletions interrupted by a crash. Call at startup. */
  recoverDeletions(): RecoveryReport {
    this.assertWriteLock();
    const journal = readJournalFileAny(
      deletionJournalPath(this.store),
      this.store.agentId,
      this.store.fsOps,
    );
    if (journal !== null && journal.kind === 'v2') return this.recoverV2();
    return recoverDeletions(this.store);
  }

  private recoverV2(): RecoveryReport {
    const journal = readJournalFileAny(
      deletionJournalPath(this.store),
      this.store.agentId,
      this.store.fsOps,
    );
    const report: RecoveryReport = {
      restored: [],
      purged: [],
      cleared: [],
      needsAttention: [],
    };
    if (journal === null || journal.kind !== 'v2') return report;
    for (const record of journal.value.records) {
      const result = executeDeletionRecovery(this.store, record.memory_id);
      report.restored.push(...result.restored);
      report.purged.push(...result.purged);
      report.cleared.push(...result.cleared);
      report.needsAttention.push(...result.needsAttention);
    }
    return report;
  }

  /**
   * Refuse to modify a store that contains cards which cannot be verified.
   * Filesystem errors propagate untouched: an unreadable store is not a
   * "healthy enough" store.
   */
  private assertStoreHealthy(): void {
    const scan = this.store.scan();
    const bad = scan.issues.filter((issue) => issue.severity === 'integrity');
    if (bad.length === 0) return;
    throw new IntegrityError(
      `refusing to modify a store that contains ${bad.length} unverified card(s); nothing was changed`,
      bad.map((issue) => `${issue.file}: ${issue.reason}`),
    );
  }

  reindex(): MemoryIndex {
    this.assertWriteLock();
    this.ensureRecovered();
    return rebuildIndex(this.store);
  }

  search(query: string, options: SearchOptions = {}): SearchHit[] {
    this.ensureRecovered();
    return searchStore(this.store, query, options, this.canWriteUnderLock());
  }

  /**
   * Build the text block that would be sent to a model.
   *
   * Two gates, both read from disk right now: general cloud-context egress, and
   * — for any card whose body is verbatim conversation — the separate raw-egress
   * switch. A general "yes" must not smuggle raw dialogue out.
   *
   * Archived cards are refused outright, even when the caller names them by id:
   * silently dropping one would send the model a context that the caller did not
   * ask for.
   */
  contextForModel(memoryIds: readonly string[]): string {
    this.ensureRecovered();
    const policy = loadPolicy(this.root);
    requireCloudContext(policy, 'building model context from memory');

    const records = memoryIds.map((id) => this.store.read(id));
    const archived = records.filter((record) => statusOf(record.meta) === 'archived');
    if (archived.length > 0) {
      throw new ValidationError(
        `cannot build model context: ${archived.map((record) => record.meta.id).join(', ')} ` +
          'is archived; unarchive it first',
      );
    }
    const rawCards = records.filter((record) => contentClassOf(record.meta) === 'raw_conversation');
    if (rawCards.length > 0) {
      requireRawConversationEgress(
        policy,
        `building model context from ${rawCards.length} raw-conversation card(s)`,
      );
    }

    return records.map((record) => `## ${record.meta.title}\n\n${record.body}`).join('\n\n');
  }

  /** Stage-4 placeholder: sharing needs an explicit switch, re-read every call. */
  assertCanShare(): void {
    requireCrossAgentShare(loadPolicy(this.root), 'sharing a memory card with another agent');
  }
}

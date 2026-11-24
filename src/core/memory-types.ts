/**
 * Shared types.
 *
 * Two on-disk formats coexist:
 *   - legacy cards (no `schema_version`) with the original five kinds;
 *   - v1 cards (`schema_version: "1"`) with the v0.9 contract fields.
 *
 * Every read-side consumer must go through `core/meta.ts` helpers instead of
 * touching `record.meta.kind` directly, so legacy mapping happens in exactly one
 * place and never leaks into v1 behaviour.
 */

/** Kinds written by the pre-v1 prototype. */
export type LegacyKind = 'experience' | 'error' | 'lesson' | 'relationship' | 'fact';

/** Historical alias; still used by the legacy projection tests. */
export type MemoryKind = LegacyKind;

export const LEGACY_KINDS: readonly LegacyKind[] = [
  'experience',
  'error',
  'lesson',
  'relationship',
  'fact',
];

/** Kinds allowed on disk for v1 cards. */
export type V1Kind = 'event' | 'lesson';

export const V1_KINDS: readonly V1Kind[] = ['event', 'lesson'];

/** What `create()` accepts: v1 kinds plus the legacy five for compatibility. */
export type InputKind = LegacyKind | V1Kind;

export const INPUT_KINDS: readonly InputKind[] = [
  'event',
  'lesson',
  'experience',
  'error',
  'relationship',
  'fact',
];

export type MemoryOrigin = 'experienced' | 'learned' | 'inferred';
export type ContentClass = 'raw_conversation' | 'distilled';
/**
 * Who classified a v1 card. `legacy` is deliberately absent: it is a read-only
 * projection value, never something a new card may claim.
 */
export type V1ClassifiedBy = 'host' | 'user_explicit' | 'migration';
/** Values a projection may emit, including the legacy marker. */
export type ClassifiedBy = V1ClassifiedBy | 'legacy';
export type Certainty = 'confirmed' | 'inferred' | 'uncertain';
export type MemoryStatus = 'active' | 'superseded' | 'archived';
export type Sensitivity = 'normal' | 'sensitive' | 'secret';

export const MEMORY_ORIGINS: readonly MemoryOrigin[] = ['experienced', 'learned', 'inferred'];
export const CONTENT_CLASSES: readonly ContentClass[] = ['raw_conversation', 'distilled'];
/** What a v1 card may store on disk. */
export const V1_CLASSIFIED_BY_VALUES: readonly V1ClassifiedBy[] = [
  'host',
  'user_explicit',
  'migration',
];
/** What a projection may emit (adds the legacy marker). */
export const PROJECTED_CLASSIFIED_BY_VALUES: readonly ClassifiedBy[] = [
  ...V1_CLASSIFIED_BY_VALUES,
  'legacy',
];
export const CERTAINTIES: readonly Certainty[] = ['confirmed', 'inferred', 'uncertain'];
export const MEMORY_STATUSES: readonly MemoryStatus[] = ['active', 'superseded', 'archived'];
export const SENSITIVITIES: readonly Sensitivity[] = ['normal', 'sensitive', 'secret'];

/** A card written before schema_version existed. Never rewritten by this code. */
export interface LegacyMeta {
  schemaVersion: 0;
  /** `mem-YYYYMMDD-HHMMSS-xxxx`, unique inside one agent's store. */
  id: string;
  agentId: string;
  kind: LegacyKind;
  title: string;
  /** Single source reference, as stored by the prototype. */
  sourceId: string;
  eventTime: string | null;
  recordedAt: string;
  tags: string[];
  containsRawConversation: boolean;
}

/** A card written by this version. Fields are used as stored, never defaulted. */
export interface V1Meta {
  schemaVersion: 1;
  id: string;
  agentId: string;
  kind: V1Kind;
  origin: MemoryOrigin;
  contentClass: ContentClass;
  classifiedBy: V1ClassifiedBy;
  certainty: Certainty;
  sourceRefs: string[];
  status: MemoryStatus;
  supersedes: string[];
  sensitivity: Sensitivity;
  title: string;
  eventTime: string | null;
  recordedAt: string;
  tags: string[];
}

/**
 * Card schema v2: the v1 fields plus the mandatory persona that recorded the
 * card. It is a read-side type for the export path; production v2 writes are
 * not enabled in 1a-7.3.
 */
export type V2Meta = Omit<V1Meta, 'schemaVersion'> & {
  schemaVersion: 2;
  personaId: string;
};

export type StoredMeta = LegacyMeta | V1Meta | V2Meta;

export interface MemoryRecord {
  meta: StoredMeta;
  body: string;
  /** Absolute path on disk, for the CLI / debugging only. */
  filePath: string;
  /** sha256 of exactly the bytes this record was parsed from. */
  digest: string;
}

export interface CreateMemoryInput {
  kind: InputKind;
  title: string;
  body: string;
  /** Legacy single reference; folded into `sourceRefs` when provided. */
  sourceId?: string;
  sourceRefs?: string[];
  eventTime?: string | null;
  tags?: string[];
  /**
   * `raw` is the legacy spelling and is accepted as an alias for
   * `raw_conversation`; the card is always stored with the v1 value.
   */
  contentClass: 'distilled' | 'raw_conversation' | 'raw';
  origin?: MemoryOrigin;
  certainty?: Certainty;
  classifiedBy?: ClassifiedBy;
  sensitivity?: Sensitivity;
  status?: MemoryStatus;
  supersedes?: string[];
  /** Test hook: pin the timestamp instead of using `new Date()`. */
  recordedAt?: Date;
}

/** One row of the derived, rebuildable index (normalised across both formats). */
export interface IndexEntry {
  id: string;
  /** v2 only: the persona that recorded the card; absent for legacy/v1. */
  personaId?: string;
  kind: V1Kind;
  title: string;
  /** v1: the stored array; legacy: `[sourceId]` (empty string → `[]`). */
  sourceRefs: string[];
  eventTime: string | null;
  recordedAt: string;
  status: MemoryStatus;
  /** sha256 of the memory file; lets us detect out-of-date indexes. */
  sha256: string;
  /** Path relative to the memory root, forward slashes. */
  path: string;
}

export interface MemoryIndexV1 {
  version: 1;
  agentId: string;
  generatedAt: string;
  entries: IndexEntry[];
}

export interface MemoryIndexV2 {
  version: 2;
  agentId: string;
  generatedAt: string;
  last_committed_transaction_id: string | null;
  deletion_commit_seq: number;
  entries: IndexEntry[];
}

export type MemoryIndex = MemoryIndexV1 | MemoryIndexV2;

/**
 * User-controlled authorization switches. All default to `false`:
 * nothing leaves the machine or reaches another agent unless the user said so.
 */
export interface Policy {
  version: 1;
  /** May memory text be placed into a remote model request? */
  allowCloudContext: boolean;
  /** May this agent share cards with other agents? */
  allowCrossAgentShare: boolean;
  /** May raw private conversation text be sent out at all? */
  allowRawConversationEgress: boolean;
  /** May a shared card be forwarded by its receiver? */
  allowForwardShared: boolean;
  updatedAt: string;
}

export type PolicyKey = Exclude<keyof Policy, 'version' | 'updatedAt'>;

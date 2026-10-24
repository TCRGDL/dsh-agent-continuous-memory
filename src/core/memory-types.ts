/**
 * Shared types. No runtime code: Node strips interfaces away entirely, so this
 * file describes the data contract without costing anything at run time.
 */

/** What a memory card is about. Deliberately small; the plan forbids heavy taxonomies. */
export type MemoryKind = 'experience' | 'error' | 'lesson' | 'relationship' | 'fact';

export const MEMORY_KINDS: readonly MemoryKind[] = [
  'experience',
  'error',
  'lesson',
  'relationship',
  'fact',
];

/** Front-matter metadata of a single memory card. */
export interface MemoryMeta {
  /** `mem-YYYYMMDD-HHMMSS-xxxx`, unique inside one agent's store. */
  id: string;
  /** Owner. Never rewritten: a card read from another agent is not "mine". */
  agentId: string;
  kind: MemoryKind;
  title: string;
  /** Where this memory came from (conversation id, URL, note id ...). */
  sourceId: string;
  /** When the event happened, if that is meaningfully known. */
  eventTime: string | null;
  /** When the system learned about it. Always present. */
  recordedAt: string;
  tags: string[];
  /**
   * The body contains verbatim conversation text. Such a card may only be put
   * into a model context when `allowRawConversationEgress` is on, not merely
   * because general cloud context is allowed.
   */
  containsRawConversation: boolean;
}

export interface MemoryRecord {
  meta: MemoryMeta;
  body: string;
  /** Absolute path on disk, for the CLI / debugging only. */
  filePath: string;
  /** sha256 of exactly the bytes this record was parsed from. */
  digest: string;
}

export interface CreateMemoryInput {
  kind: MemoryKind;
  title: string;
  body: string;
  sourceId: string;
  eventTime?: string | null;
  tags?: string[];
  /**
   * What the body is. Required: an omitted class used to be read as "distilled",
   * which let verbatim conversation bypass the raw-egress switch when a caller
   * forgot the argument. Callers must now say which one they mean.
   */
  contentClass: 'distilled' | 'raw';
  /** Test hook: pin the timestamp instead of using `new Date()`. */
  recordedAt?: Date;
}

/** One row of the derived, rebuildable index. */
export interface IndexEntry {
  id: string;
  kind: MemoryKind;
  title: string;
  sourceId: string;
  eventTime: string | null;
  recordedAt: string;
  /** sha256 of the memory file; lets us detect out-of-date indexes. */
  sha256: string;
  /** Path relative to the memory root, forward slashes. */
  path: string;
}

export interface MemoryIndex {
  version: 1;
  agentId: string;
  generatedAt: string;
  entries: IndexEntry[];
}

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

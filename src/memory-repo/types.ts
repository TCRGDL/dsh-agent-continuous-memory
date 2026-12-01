/** Schema definitions for the per-Agent memory repository. */

export const REPO_FORMAT = 'agentmemory-repo' as const;
export const REPO_FORMAT_VERSION = 1 as const;
export const DEFAULT_TEMPLATE_VERSION = '1.0';
export const INDEX_VERSION = 1 as const;

export const ENTRY_TYPES = ['event', 'decision', 'experience', 'fact', 'reference'] as const;
export const ENTRY_SCOPES = ['agent', 'project'] as const;
export const ENTRY_STATUSES = ['active', 'archived', 'superseded'] as const;
export const ENTRY_IMPORTANCES = ['high', 'normal', 'low'] as const;
export const ENTRY_SOURCES = ['conversation', 'user', 'document', 'inference'] as const;

export type EntryType = (typeof ENTRY_TYPES)[number];
export type EntryScope = (typeof ENTRY_SCOPES)[number];
export type EntryStatus = (typeof ENTRY_STATUSES)[number];
export type EntryImportance = (typeof ENTRY_IMPORTANCES)[number];
export type EntrySource = (typeof ENTRY_SOURCES)[number];

export interface RepoRecord {
  format: typeof REPO_FORMAT;
  format_version: typeof REPO_FORMAT_VERSION;
  agent_id: string;
  template_version: string;
  created_at: string;
  death_epoch: number;
}

export interface EntryMeta {
  id: string;
  title: string;
  summary: string;
  type: EntryType;
  scope: EntryScope;
  project: string | null;
  tags: string[];
  status: EntryStatus;
  importance: EntryImportance;
  supersedes: string[];
  superseded_by: string | null;
  source: EntrySource;
  created_at: string;
  updated_at: string;
}

export interface EntryRecord {
  meta: EntryMeta;
  body: string;
  /** Path relative to the repository root, using POSIX separators. */
  path: string;
  filePath: string;
}

export interface IndexEntry extends EntryMeta {
  path: string;
}

export interface IndexFile {
  version: typeof INDEX_VERSION;
  updated_at: string;
  entries: IndexEntry[];
}

export interface CreateEntryInput {
  title: string;
  summary: string;
  type: EntryType;
  scope: EntryScope;
  project?: string | null;
  tags?: string[];
  status?: EntryStatus;
  importance?: EntryImportance;
  supersedes?: string[];
  source?: EntrySource;
  body: string;
  /** Host may supply one; otherwise it is generated. */
  id?: string;
}

export interface UpdateEntryInput {
  title?: string;
  summary?: string;
  tags?: string[];
  status?: EntryStatus;
  importance?: EntryImportance;
  supersedes?: string[];
  superseded_by?: string | null;
  body?: string;
}

export const LIMITS = {
  maxTitle: 200,
  maxSummary: 200,
  maxBody: 256 * 1024,
  maxTags: 32,
  maxTag: 64,
  maxProject: 64,
} as const;

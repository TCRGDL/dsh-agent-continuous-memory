/** Schema definitions for the per-Agent memory repository. */
export const REPO_FORMAT = 'agentmemory-repo';
export const REPO_FORMAT_VERSION = 1;
export const DEFAULT_TEMPLATE_VERSION = '1.0';
export const INDEX_VERSION = 1;
export const ENTRY_TYPES = ['event', 'decision', 'experience', 'fact', 'reference'];
export const ENTRY_SCOPES = ['agent', 'project'];
export const ENTRY_STATUSES = ['active', 'archived', 'superseded'];
export const ENTRY_IMPORTANCES = ['high', 'normal', 'low'];
export const ENTRY_SOURCES = ['conversation', 'user', 'document', 'inference'];
export const LIMITS = {
    maxTitle: 200,
    maxSummary: 200,
    maxBody: 256 * 1024,
    maxTags: 32,
    maxTag: 64,
    maxProject: 64,
};

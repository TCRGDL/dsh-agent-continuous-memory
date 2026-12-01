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
export const LEGACY_KINDS = [
    'experience',
    'error',
    'lesson',
    'relationship',
    'fact',
];
export const V1_KINDS = ['event', 'lesson'];
export const INPUT_KINDS = [
    'event',
    'lesson',
    'experience',
    'error',
    'relationship',
    'fact',
];
export const MEMORY_ORIGINS = ['experienced', 'learned', 'inferred'];
export const CONTENT_CLASSES = ['raw_conversation', 'distilled'];
/** What a v1 card may store on disk. */
export const V1_CLASSIFIED_BY_VALUES = [
    'host',
    'user_explicit',
    'migration',
];
/** What a projection may emit (adds the legacy marker). */
export const PROJECTED_CLASSIFIED_BY_VALUES = [
    ...V1_CLASSIFIED_BY_VALUES,
    'legacy',
];
export const CERTAINTIES = ['confirmed', 'inferred', 'uncertain'];
export const MEMORY_STATUSES = ['active', 'superseded', 'archived'];
export const SENSITIVITIES = ['normal', 'sensitive', 'secret'];

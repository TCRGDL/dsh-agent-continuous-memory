/**
 * Accessors that normalise legacy and v1 cards.
 *
 * Callers must not read `meta.kind` / `meta.sourceId` directly: a v1 card has
 * neither a single `sourceId` nor a legacy kind. Everything read-side goes
 * through these helpers, which keeps the compatibility inference in one place.
 */

import type {
  Certainty,
  ClassifiedBy,
  ContentClass,
  LegacyKind,
  LegacyMeta,
  MemoryOrigin,
  MemoryStatus,
  Sensitivity,
  StoredMeta,
  V1Kind,
  V1Meta,
} from './memory-types.ts';

/**
 * Frozen legacy mapping (see STAGE1A_02_DESIGN.md §4).
 *
 * `confirmed` below is a *strategic compatibility interpretation*, not evidence
 * stored in the old card. In particular `relationship` never recorded that the
 * narrator experienced the event or that the claim was verified — the mapping
 * keeps the stronger reading only to avoid drifting from the frozen 1a-1 table.
 */
export const LEGACY_KIND_MAP: Readonly<
  Record<LegacyKind, { kind: V1Kind; origin: MemoryOrigin; certainty: Certainty }>
> = {
  experience: { kind: 'event', origin: 'experienced', certainty: 'confirmed' },
  relationship: { kind: 'event', origin: 'experienced', certainty: 'confirmed' },
  error: { kind: 'lesson', origin: 'experienced', certainty: 'confirmed' },
  lesson: { kind: 'lesson', origin: 'learned', certainty: 'uncertain' },
  fact: { kind: 'event', origin: 'learned', certainty: 'inferred' },
};

export function isV1(meta: StoredMeta): meta is V1Meta {
  return meta.schemaVersion === 1;
}

export function isLegacy(meta: StoredMeta): meta is LegacyMeta {
  return meta.schemaVersion === 0;
}

export function kindOf(meta: StoredMeta): V1Kind {
  return isV1(meta) ? meta.kind : LEGACY_KIND_MAP[meta.kind].kind;
}

export function originOf(meta: StoredMeta): MemoryOrigin {
  return isV1(meta) ? meta.origin : LEGACY_KIND_MAP[meta.kind].origin;
}

export function certaintyOf(meta: StoredMeta): Certainty {
  return isV1(meta) ? meta.certainty : LEGACY_KIND_MAP[meta.kind].certainty;
}

export function contentClassOf(meta: StoredMeta): ContentClass {
  return isV1(meta) ? meta.contentClass : meta.containsRawConversation ? 'raw_conversation' : 'distilled';
}

export function classifiedByOf(meta: StoredMeta): ClassifiedBy {
  return isV1(meta) ? meta.classifiedBy : 'legacy';
}

export function statusOf(meta: StoredMeta): MemoryStatus {
  return isV1(meta) ? meta.status : 'active';
}

export function sensitivityOf(meta: StoredMeta): Sensitivity {
  return isV1(meta) ? meta.sensitivity : 'normal';
}

export function sourceRefsOf(meta: StoredMeta): string[] {
  if (isV1(meta)) return [...meta.sourceRefs];
  return meta.sourceId === '' ? [] : [meta.sourceId];
}

export function supersedesOf(meta: StoredMeta): string[] {
  return isV1(meta) ? [...meta.supersedes] : [];
}

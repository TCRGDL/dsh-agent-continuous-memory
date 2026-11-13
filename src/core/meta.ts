/**
 * Accessors that normalise legacy, v1 and v2 cards.
 *
 * Callers must not read `meta.kind` / `meta.sourceId` / `meta.personaId`
 * directly: a v1 card has neither a single `sourceId` nor a legacy kind, and
 * only v2 has a persona source. Everything read-side goes through these
 * helpers, which keeps the compatibility inference in one place.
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
  V2Meta,
} from './memory-types.ts';

export const LEGACY_KIND_MAP: Readonly<
  Record<LegacyKind, { kind: V1Kind; origin: MemoryOrigin; certainty: Certainty }>
> = {
  experience: { kind: 'event', origin: 'experienced', certainty: 'confirmed' },
  relationship: { kind: 'event', origin: 'experienced', certainty: 'confirmed' },
  error: { kind: 'lesson', origin: 'experienced', certainty: 'confirmed' },
  lesson: { kind: 'lesson', origin: 'learned', certainty: 'uncertain' },
  fact: { kind: 'event', origin: 'learned', certainty: 'inferred' },
};

export function isV2(meta: StoredMeta): meta is V2Meta {
  return meta.schemaVersion === 2;
}

export function isV1(meta: StoredMeta): meta is V1Meta {
  return meta.schemaVersion === 1;
}

export function isLegacy(meta: StoredMeta): meta is LegacyMeta {
  return meta.schemaVersion === 0;
}

export function kindOf(meta: StoredMeta): V1Kind {
  return isLegacy(meta) ? LEGACY_KIND_MAP[meta.kind].kind : meta.kind;
}

export function originOf(meta: StoredMeta): MemoryOrigin {
  return isLegacy(meta) ? LEGACY_KIND_MAP[meta.kind].origin : meta.origin;
}

export function certaintyOf(meta: StoredMeta): Certainty {
  return isLegacy(meta) ? LEGACY_KIND_MAP[meta.kind].certainty : meta.certainty;
}

export function contentClassOf(meta: StoredMeta): ContentClass {
  if (isLegacy(meta)) return meta.containsRawConversation ? 'raw_conversation' : 'distilled';
  return meta.contentClass;
}

export function classifiedByOf(meta: StoredMeta): ClassifiedBy {
  return isLegacy(meta) ? 'legacy' : meta.classifiedBy;
}

export function statusOf(meta: StoredMeta): MemoryStatus {
  return isLegacy(meta) ? 'active' : meta.status;
}

export function sensitivityOf(meta: StoredMeta): Sensitivity {
  return isLegacy(meta) ? 'normal' : meta.sensitivity;
}

export function sourceRefsOf(meta: StoredMeta): string[] {
  if (isLegacy(meta)) return meta.sourceId === '' ? [] : [meta.sourceId];
  return [...meta.sourceRefs];
}

export function supersedesOf(meta: StoredMeta): string[] {
  return isLegacy(meta) ? [] : [...meta.supersedes];
}

/** Persona source of a v2 card; legacy/v1 stay undefined (never inferred). */
export function personaIdOf(meta: StoredMeta): string | undefined {
  return isV2(meta) ? meta.personaId : undefined;
}

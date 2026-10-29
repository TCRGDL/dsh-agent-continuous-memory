/**
 * Read-only projection from the stored card to the v0.9 data contract.
 *
 * Stage 1a-1 deliberately does **not** change the on-disk format: legacy cards
 * keep their bytes and their old `kind`, and every new field is derived at read
 * time. Writing the new fields is a later task (1a-2), so the projection has to
 * be honest about what it guessed:
 *
 *   - `classified_by = "legacy"` — the card predates the field;
 *   - `certainty` follows the conservative defaults below, never `confirmed`
 *     for anything that was not recorded as experienced;
 *   - the old kind is preserved as a `legacy_kind:<value>` tag instead of being
 *     silently dropped.
 */

import type { MemoryKind, MemoryRecord } from './memory-types.ts';

export type ProjectedKind = 'event' | 'lesson';
export type MemoryOrigin = 'experienced' | 'learned' | 'inferred';
export type ContentClass = 'raw_conversation' | 'distilled';
export type ClassifiedBy = 'host' | 'user_explicit' | 'migration' | 'legacy';
export type Certainty = 'confirmed' | 'inferred' | 'uncertain';
export type MemoryStatus = 'active' | 'superseded' | 'archived';
export type Sensitivity = 'normal' | 'sensitive' | 'secret';

export interface MemoryView {
  id: string;
  agentId: string;
  /** Contract version this projection targets. */
  schemaVersion: 1;
  kind: ProjectedKind;
  origin: MemoryOrigin;
  contentClass: ContentClass;
  classifiedBy: ClassifiedBy;
  certainty: Certainty;
  sourceRefs: string[];
  status: MemoryStatus;
  supersedes: string[];
  sensitivity: Sensitivity;
  title: string;
  eventTime: string | null;
  recordedAt: string;
  /** Tags including the `legacy_kind:<value>` marker when the card is legacy. */
  tags: string[];
  body: string;
}

/** Old five-value kinds → (kind, origin, certainty). */
export const LEGACY_KIND_MAP: Readonly<
  Record<MemoryKind, { kind: ProjectedKind; origin: MemoryOrigin; certainty: Certainty }>
> = {
  experience: { kind: 'event', origin: 'experienced', certainty: 'confirmed' },
  relationship: { kind: 'event', origin: 'experienced', certainty: 'confirmed' },
  error: { kind: 'lesson', origin: 'experienced', certainty: 'confirmed' },
  // A general lesson may have been learned rather than lived; do not claim
  // confirmation the file never recorded.
  lesson: { kind: 'lesson', origin: 'learned', certainty: 'uncertain' },
  // A bare "fact" is knowledge without a stated source; treat it as inferred.
  fact: { kind: 'event', origin: 'learned', certainty: 'inferred' },
};

export function projectMemory(record: MemoryRecord): MemoryView {
  const mapped = LEGACY_KIND_MAP[record.meta.kind];
  const legacyTag = `legacy_kind:${record.meta.kind}`;
  const tags = record.meta.tags.includes(legacyTag)
    ? [...record.meta.tags]
    : [...record.meta.tags, legacyTag];

  return {
    id: record.meta.id,
    agentId: record.meta.agentId,
    schemaVersion: 1,
    kind: mapped.kind,
    origin: mapped.origin,
    contentClass: record.meta.containsRawConversation ? 'raw_conversation' : 'distilled',
    classifiedBy: 'legacy',
    certainty: mapped.certainty,
    sourceRefs: record.meta.sourceId === '' ? [] : [record.meta.sourceId],
    status: 'active',
    supersedes: [],
    sensitivity: 'normal',
    title: record.meta.title,
    eventTime: record.meta.eventTime,
    recordedAt: record.meta.recordedAt,
    tags,
    body: record.body,
  };
}

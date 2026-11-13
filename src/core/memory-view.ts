/**
 * Read-only projection onto the v0.9 contract.
 *
 * Two paths, deliberately separate:
 *   - `projectLegacyRecord()` applies the frozen legacy mapping (and labels the
 *     result `classified_by: "legacy"`, `sensitivity: "normal"`, ...);
 *   - v1 cards are converted field-for-field, so their stored `origin`,
 *     `certainty`, `classified_by`, `status`, `supersedes`, `sensitivity` and
 *     `source_refs` are never replaced by legacy defaults.
 *
 * Neither path writes to disk.
 */

import { LEGACY_KIND_MAP, isV1, isV2 } from './meta.ts';
import type {
  Certainty,
  ClassifiedBy,
  ContentClass,
  LegacyMeta,
  MemoryOrigin,
  MemoryRecord,
  MemoryStatus,
  Sensitivity,
  V1Kind,
  V1Meta,
  V2Meta,
} from './memory-types.ts';

export type ProjectedKind = V1Kind;
export type { Certainty, ClassifiedBy, ContentClass, MemoryOrigin, MemoryStatus, Sensitivity };

export interface MemoryView {
  id: string;
  agentId: string;
  /** Contract version this projection targets. */
  schemaVersion: 1 | 2;
  /** v2 only: the persona that recorded the card. */
  personaId?: string;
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

export { LEGACY_KIND_MAP };

function viewFromV1(meta: V1Meta, body: string): MemoryView {
  return {
    id: meta.id,
    agentId: meta.agentId,
    schemaVersion: 1,
    kind: meta.kind,
    origin: meta.origin,
    contentClass: meta.contentClass,
    classifiedBy: meta.classifiedBy,
    certainty: meta.certainty,
    sourceRefs: [...meta.sourceRefs],
    status: meta.status,
    supersedes: [...meta.supersedes],
    sensitivity: meta.sensitivity,
    title: meta.title,
    eventTime: meta.eventTime,
    recordedAt: meta.recordedAt,
    tags: [...meta.tags],
    body,
  };
}


function viewFromV2(meta: V2Meta, body: string): MemoryView {
  return {
    id: meta.id,
    agentId: meta.agentId,
    schemaVersion: 2,
    personaId: meta.personaId,
    kind: meta.kind,
    origin: meta.origin,
    contentClass: meta.contentClass,
    classifiedBy: meta.classifiedBy,
    certainty: meta.certainty,
    sourceRefs: [...meta.sourceRefs],
    status: meta.status,
    supersedes: [...meta.supersedes],
    sensitivity: meta.sensitivity,
    title: meta.title,
    eventTime: meta.eventTime,
    recordedAt: meta.recordedAt,
    tags: [...meta.tags],
    body,
  };
}

export function projectLegacyRecord(record: MemoryRecord & { meta: LegacyMeta }): MemoryView {
  const meta = record.meta;
  const mapped = LEGACY_KIND_MAP[meta.kind];
  const legacyTag = `legacy_kind:${meta.kind}`;
  const tags = meta.tags.includes(legacyTag) ? [...meta.tags] : [...meta.tags, legacyTag];

  return {
    id: meta.id,
    agentId: meta.agentId,
    schemaVersion: 1,
    kind: mapped.kind,
    origin: mapped.origin,
    contentClass: meta.containsRawConversation ? 'raw_conversation' : 'distilled',
    classifiedBy: 'legacy',
    certainty: mapped.certainty,
    sourceRefs: meta.sourceId === '' ? [] : [meta.sourceId],
    status: 'active',
    supersedes: [],
    sensitivity: 'normal',
    title: meta.title,
    eventTime: meta.eventTime,
    recordedAt: meta.recordedAt,
    tags,
    body: record.body,
  };
}

export function projectMemory(record: MemoryRecord): MemoryView {
  if (isV2(record.meta)) return viewFromV2(record.meta, record.body);
  if (isV1(record.meta)) return viewFromV1(record.meta, record.body);
  return projectLegacyRecord(record as MemoryRecord & { meta: LegacyMeta });
}

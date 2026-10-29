/**
 * Input compatibility layer.
 *
 * The persisted contract only knows `event` / `lesson`. The prototype's five
 * kinds are still accepted from callers, but they are translated here — and
 * only here — so the write path never has to consult the legacy projection or
 * inherit values like `classified_by: "legacy"`.
 */

import { ValidationError } from './errors.ts';
import { LEGACY_KIND_MAP } from './meta.ts';
import {
  CERTAINTIES,
  CLASSIFIED_BY_VALUES,
  CONTENT_CLASSES,
  MEMORY_ORIGINS,
  MEMORY_STATUSES,
  SENSITIVITIES,
  V1_KINDS,
} from './memory-types.ts';
import type {
  Certainty,
  ClassifiedBy,
  ContentClass,
  CreateMemoryInput,
  LegacyKind,
  MemoryOrigin,
  MemoryStatus,
  Sensitivity,
  V1Kind,
} from './memory-types.ts';

export interface NormalizedCreate {
  kind: V1Kind;
  origin: MemoryOrigin;
  certainty: Certainty;
  contentClass: ContentClass;
  classifiedBy: ClassifiedBy;
  sensitivity: Sensitivity;
  status: MemoryStatus;
  supersedes: string[];
  sourceRefs: string[];
  tags: string[];
}

function pickEnum<T extends string>(
  value: unknown,
  allowed: readonly T[],
  field: string,
): T | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== 'string' || !allowed.includes(value as T)) {
    throw new ValidationError(`${field} must be one of ${allowed.join(', ')}`);
  }
  return value as T;
}

export function normalizeCreateInput(input: CreateMemoryInput): NormalizedCreate {
  const contentClass: ContentClass =
    input.contentClass === 'raw' ? 'raw_conversation' : input.contentClass;
  if (!CONTENT_CLASSES.includes(contentClass)) {
    throw new ValidationError('contentClass must be "raw_conversation" or "distilled"');
  }

  const tags = [...(input.tags ?? [])];
  let kind: V1Kind;
  let origin: MemoryOrigin | undefined;
  let certainty: Certainty | undefined;

  if (V1_KINDS.includes(input.kind as V1Kind)) {
    kind = input.kind as V1Kind;
  } else {
    const mapped = LEGACY_KIND_MAP[input.kind as LegacyKind];
    if (!mapped) throw new ValidationError(`unknown kind: ${JSON.stringify(input.kind)}`);
    kind = mapped.kind;
    origin = mapped.origin;
    certainty = mapped.certainty;
    tags.push(`legacy_kind:${input.kind}`);
  }

  const sourceRefs = input.sourceRefs ?? (input.sourceId === undefined ? [] : [input.sourceId]);

  return {
    kind,
    // v1 callers must say what they mean; absent that, the weakest claim wins.
    origin: pickEnum(input.origin, MEMORY_ORIGINS, 'origin') ?? origin ?? 'inferred',
    certainty: pickEnum(input.certainty, CERTAINTIES, 'certainty') ?? certainty ?? 'uncertain',
    contentClass,
    // A new card is written by the core on behalf of a trusted caller; it is
    // never labelled "legacy" and never inherits that projection.
    classifiedBy: pickEnum(input.classifiedBy, CLASSIFIED_BY_VALUES, 'classifiedBy') ?? 'host',
    sensitivity: pickEnum(input.sensitivity, SENSITIVITIES, 'sensitivity') ?? 'normal',
    status: pickEnum(input.status, MEMORY_STATUSES, 'status') ?? 'active',
    supersedes: [...(input.supersedes ?? [])],
    sourceRefs: [...sourceRefs],
    tags,
  };
}

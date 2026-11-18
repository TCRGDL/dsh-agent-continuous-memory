/**
 * Public entry point — the only file that may know about the host runtime.
 *
 * Everything below this layer (core, storage, indexing, review) is plain Node
 * with no host imports. When the DSH plugin interface changes, the adapter here
 * is what gets rewritten; the memory logic does not move.
 *
 * Deliberately no `@deepseek-ai/*` import: this package must stay usable from a
 * plain Node process (tests, CLI, a future desktop shell) and reviewable by a
 * model that has never seen DSH.
 */

export { MemoryService, timestampPrefix } from './core/memory-service.ts';
export type { MemoryServiceOptions } from './core/memory-service.ts';
export { createTrustedSession } from './core/trusted-session.ts';
export type { TrustedSession, TrustedSessionInput } from './core/trusted-session.ts';

export {
  assertAgentId,
  assertMemoryId,
  defaultPolicy,
  isInside,
  loadPolicy,
  requireCloudContext,
  requireCrossAgentShare,
  requireRawConversationEgress,
  savePolicy,
  setPolicyFlag,
} from './core/access-policy.ts';

export {
  agentDir,
  agentMemoriesDir,
  defaultMemoryRoot,
  memoryFilePath,
  resolveMemoryRoot,
} from './core/paths.ts';

export { LocalMemoryStore } from './storage/local-store.ts';
export { LEGACY_KIND_MAP, projectLegacyRecord, projectMemory } from './core/memory-view.ts';
export { normalizeCreateInput } from './core/create-input.ts';
export { createFaultFsOps, nodeFsOps } from './core/fsops.ts';
export { AgentLock, breakLock, lockStatus } from './core/lock.ts';
export { createRootBackup } from './backup/create.ts';
export { createAgentExport } from './backup/export.ts';
export { initAgentWorkspace, migrateAgentWorkspace } from './workspace/initialize.ts';
export type { WorkspaceInitOptions, WorkspaceInitResult, WorkspaceMigrationResult } from './workspace/initialize.ts';
export type { CreateExportOptions } from './backup/export.ts';
export type { CreateBackupOptions } from './backup/create.ts';
export { verifyArchive } from './backup/verify.ts';
export type { ArchiveKind, BackupManifest, ExportManifest, VerifyReport } from './backup/verify.ts';
export type { LockInfo, LockStatus } from './core/lock.ts';
export type { DurabilityCapabilities, FaultPlan, FaultingFsOps, FsOps, FsOpsV1b } from './core/fsops.ts';
export {
  certaintyOf,
  classifiedByOf,
  contentClassOf,
  isV1,
  isV2,
  kindOf,
  originOf,
  personaIdOf,
  sensitivityOf,
  sourceRefsOf,
  statusOf,
  supersedesOf,
} from './core/meta.ts';
export type { MemoryView, ProjectedKind } from './core/memory-view.ts';
export {
  indexIsFresh,
  loadIndex,
  searchIndex,
  summarizeIndex,
} from './indexing/indexer.ts';
export type { SearchHit } from './indexing/indexer.ts';
export { buildReviewPack, exclusionReason, scanText } from './review/review-pack.ts';

export {
  AppError,
  DurabilityLimitedError,
  NotFoundError,
  PolicyError,
  SecurityError,
  ValidationError,
} from './core/errors.ts';

export type {
  Certainty,
  ClassifiedBy,
  ContentClass,
  CreateMemoryInput,
  IndexEntry,
  InputKind,
  MemoryIndex,
  MemoryKind,
  MemoryOrigin,
  MemoryRecord,
  MemoryStatus,
  Policy,
  PolicyKey,
  Sensitivity,
  StoredMeta,
  V1Kind,
  V1Meta,
  V2Meta,
  LegacyMeta,
} from './core/memory-types.ts';

import { MemoryService } from './core/memory-service.ts';
import type { MemoryServiceOptions } from './core/memory-service.ts';

/** Convenience factory used by hosts; identical to `new MemoryService(options)`. */
export function createMemoryService(options: MemoryServiceOptions): MemoryService {
  return new MemoryService(options);
}

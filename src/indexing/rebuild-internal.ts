/**
 * Index rebuild with an injectable reader — test seam only.
 *
 * Deliberately NOT exported from `src/index.ts`: a host must not be able to
 * hand the storage layer a reader that skips `readFileVerified()`. Tests import
 * this module directly to simulate filesystem failures (EACCES, ELOOP, ...).
 */

import { scanMemories } from '../storage/scan.ts';
import type { ReadBytes } from '../storage/scan.ts';
import type { LocalMemoryStore } from '../storage/local-store.ts';
import type { MemoryIndex } from '../core/memory-types.ts';
import { IntegrityError } from '../core/errors.ts';
import { writeIndex } from './indexer.ts';

export function rebuildIndexWith(store: LocalMemoryStore, read: ReadBytes): MemoryIndex {
  const scan = scanMemories(store.memoriesDirPath(), store.agentId, read, store.fsOps);
  const bad = scan.issues.filter((issue) => issue.severity === 'integrity');
  if (bad.length > 0) {
    throw new IntegrityError(
      `refusing to write an index from an incomplete scan: ${bad.length} card(s) could not be verified`,
      bad.map((issue) => `${issue.file}: ${issue.reason}`),
    );
  }
  return writeIndex(store, scan.records);
}

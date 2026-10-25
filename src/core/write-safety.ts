/**
 * Post-write failure handling.
 *
 * A write can succeed and the follow-up step (reading the card back, updating
 * the index) can still fail. There are two honest outcomes:
 *
 *   1. the card was still ours → remove exactly that file, keep the old index,
 *      rethrow the original error;
 *   2. it could not be proven to be ours (replaced, or removal failed) → do not
 *      guess: report a partial commit that names the memory id.
 *
 * This is deliberately not a transaction. Faking one with more filesystem
 * operations would add races rather than remove them.
 */

import { PartialCommitError } from './errors.ts';
import { removeIfSameFile } from './fs-safe.ts';
import type { FileIdentity } from './fs-safe.ts';

/** Throws: the original error when rolled back, a partial-commit error when not. */
export function rollbackOrReport(
  filePath: string,
  identity: FileIdentity | null,
  memoryId: string,
  cause: unknown,
): never {
  if (removeIfSameFile(filePath, identity)) {
    throw cause;
  }

  const reason = cause instanceof Error ? cause.message : String(cause);
  throw new PartialCommitError(
    `memory ${memoryId} was written but could not be rolled back after a later step failed; ` +
      `the card may still exist on disk while the index was not updated (${reason})`,
    memoryId,
  );
}

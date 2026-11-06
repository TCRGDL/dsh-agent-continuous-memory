/**
 * Shared publish step for backup/export archives.
 *
 * The buffer must already have been verified via `verifyArchive()`. Publishing
 * writes a uniquely named temporary file in the target directory, renames it
 * into place, and re-reads the final file to prove the bytes that landed are the
 * bytes that were verified. A failed rename removes the temporary file only when
 * its identity is still ours.
 */

import { randomBytes } from 'node:crypto';
import { basename, dirname, join, resolve } from 'node:path';
import { IntegrityError, ValidationError } from '../core/errors.ts';
import {
  fileIdentity,
  lstatOrNull,
  readFileVerified,
  removeIfSameFile,
  renameWithRetry,
  writeExclusive,
  type FileIdentity,
} from '../core/fs-safe.ts';
import { sha256 } from '../core/hash.ts';

export function publishArchive(outputPath: string, buffer: Buffer): void {
  const target = resolve(outputPath);
  const parent = dirname(target);
  const parentStat = lstatOrNull(parent);
  if (parentStat === null || !parentStat.isDirectory()) {
    throw new ValidationError(`output directory does not exist: ${parent}`);
  }
  if (lstatOrNull(target) !== null) {
    throw new ValidationError(`output already exists, refusing to overwrite: ${target}`);
  }

  const temp = join(parent, `.${basename(target)}.${randomBytes(6).toString('hex')}.tmp`);
  const identity: FileIdentity | null = writeExclusive(temp, buffer);
  try {
    renameWithRetry(temp, target);
  } catch (error) {
    removeIfSameFile(temp, identity);
    throw error;
  }

  const written = readFileVerified(target, 'published archive');
  if (sha256(written) !== sha256(buffer)) {
    throw new IntegrityError(
      `${target} was published but its bytes do not match what was verified; ` +
        'inspect the file before deleting it',
    );
  }
}

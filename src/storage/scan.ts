/**
 * Directory scan for one agent.
 *
 * Kept out of `LocalMemoryStore` so tests can inject a failing reader without
 * that seam appearing in the public class or in `src/index.ts`. The rule this
 * module encodes:
 *
 *   - a *content* problem (bad front matter, wrong owner, linked card) is an
 *     issue: report it and keep scanning;
 *   - anything else is a filesystem problem (EACCES, EIO, ELOOP, ENOTDIR,
 *     EINVAL, ESTALE ...) and aborts the whole scan.
 *
 * Aborting matters because the index is rewritten from the scan result: a
 * partial list would make readable memories look deleted.
 */

import { join } from 'node:path';
import { MEMORY_ID_RE } from '../core/access-policy.ts';
import { readFileVerified } from '../core/fs-safe.ts';
import { nodeFsOps } from '../core/fsops.ts';
import type { FsOpsV1b } from '../core/fsops.ts';
import { UntrustedFileError, ValidationError } from '../core/errors.ts';
import { sha256 } from '../core/hash.ts';
import { parseStoredCard } from './frontmatter.ts';
import type { MemoryRecord } from '../core/memory-types.ts';

export interface StoreIssue {
  file: string;
  reason: string;
  /**
   * `data`  — the card's own content is malformed (bad front matter, id/filename
   *           mismatch). Safe to skip: the card really is unreadable as written.
   * `integrity` — the card cannot be trusted (link, hard link, foreign owner,
   *           replaced mid-read). Skipping it would hide a real memory, so the
   *           index must not be rebuilt from this scan.
   */
  severity: 'data' | 'integrity';
}

export interface ScanResult {
  records: MemoryRecord[];
  issues: StoreIssue[];
}

/** How bytes for one file are obtained. Internal seam for failure tests. */
export type ReadBytes = (path: string) => Buffer;

export function scanMemories(
  memoriesDir: string,
  agentId: string,
  read: ReadBytes | undefined = undefined,
  ops: FsOpsV1b = nodeFsOps,
): ScanResult {
  const readBytes: ReadBytes = read ?? ((path) => readFileVerified(path, path, ops));
  const records: MemoryRecord[] = [];
  const issues: StoreIssue[] = [];

  const names = ops.readdir(memoriesDir)
    .filter((entry) => entry.endsWith('.md'))
    .sort();

  for (const name of names) {
    const expectedId = name.slice(0, -3);
    if (!MEMORY_ID_RE.test(expectedId)) {
      issues.push({ file: name, reason: 'filename is not a valid memory id', severity: 'data' });
      continue;
    }

    const filePath = join(memoriesDir, name);
    try {
      const bytes = readBytes(filePath);
      const { meta, body } = parseStoredCard(bytes.toString('utf8'), filePath);

      if (meta.agentId !== agentId) {
        throw new UntrustedFileError(
          `memory file belongs to agent ${meta.agentId}, but store is for ${agentId}`,
        );
      }
      if (meta.id !== expectedId) {
        issues.push({
          file: name,
          reason: `front matter id ${meta.id} does not match filename ${expectedId}`,
          severity: 'data',
        });
        continue;
      }

      records.push({ meta, body, filePath, digest: sha256(bytes) });
    } catch (error) {
      if (error instanceof ValidationError) {
        issues.push({ file: name, reason: error.message, severity: 'data' });
        continue;
      }
      if (error instanceof UntrustedFileError) {
        // The file exists and looks like a card, but we cannot prove what it is.
        // Skipping it silently would make a real memory look deleted.
        issues.push({ file: name, reason: error.message, severity: 'integrity' });
        continue;
      }
      // Filesystem problem: the store cannot be enumerated reliably at all.
      throw error;
    }
  }

  records.sort((left, right) => {
    const byTime = right.meta.recordedAt.localeCompare(left.meta.recordedAt);
    return byTime !== 0 ? byTime : left.meta.id.localeCompare(right.meta.id);
  });

  return { records, issues };
}

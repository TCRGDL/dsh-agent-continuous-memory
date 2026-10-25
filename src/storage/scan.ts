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

import { readdirSync } from 'node:fs';
import { join } from 'node:path';
import { MEMORY_ID_RE } from '../core/access-policy.ts';
import { readFileVerified } from '../core/fs-safe.ts';
import { UntrustedFileError, ValidationError } from '../core/errors.ts';
import { sha256 } from '../core/hash.ts';
import { parseMemory } from './frontmatter.ts';
import type { MemoryRecord } from '../core/memory-types.ts';

export interface StoreIssue {
  file: string;
  reason: string;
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
  read: ReadBytes = readFileVerified,
): ScanResult {
  const records: MemoryRecord[] = [];
  const issues: StoreIssue[] = [];

  const names = readdirSync(memoriesDir)
    .filter((entry) => entry.endsWith('.md'))
    .sort();

  for (const name of names) {
    const expectedId = name.slice(0, -3);
    if (!MEMORY_ID_RE.test(expectedId)) {
      issues.push({ file: name, reason: 'filename is not a valid memory id' });
      continue;
    }

    const filePath = join(memoriesDir, name);
    try {
      const bytes = read(filePath);
      const { meta, body } = parseMemory(bytes.toString('utf8'), filePath);

      if (meta.agentId !== agentId) {
        throw new UntrustedFileError(
          `memory file belongs to agent ${meta.agentId}, but store is for ${agentId}`,
        );
      }
      if (meta.id !== expectedId) {
        issues.push({
          file: name,
          reason: `front matter id ${meta.id} does not match filename ${expectedId}`,
        });
        continue;
      }

      records.push({ meta, body, filePath, digest: sha256(bytes) });
    } catch (error) {
      // Only these two mean "this card is bad". Everything else means the
      // filesystem could not answer, and a partial index must not be written.
      if (error instanceof ValidationError || error instanceof UntrustedFileError) {
        issues.push({ file: name, reason: error.message });
        continue;
      }
      throw error;
    }
  }

  records.sort((left, right) => {
    const byTime = right.meta.recordedAt.localeCompare(left.meta.recordedAt);
    return byTime !== 0 ? byTime : left.meta.id.localeCompare(right.meta.id);
  });

  return { records, issues };
}

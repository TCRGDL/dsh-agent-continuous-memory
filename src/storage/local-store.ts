/**
 * File-level storage for one agent.
 *
 * This layer knows nothing about kinds, validation or semantics — but it does
 * not trust the filesystem either. Before every read, write or delete it
 * resolves the layout one component at a time and refuses links, junctions and
 * aliased paths, so `agents/agent_a` cannot silently be `agents/agent_b`.
 *
 * There is no parameter anywhere that names a *different* agent, so "read agent
 * B's file while holding agent A's store" is not expressible even before the
 * filesystem checks run.
 */

import { existsSync, mkdirSync, readdirSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { NotFoundError, SecurityError } from '../core/errors.ts';
import { MEMORY_ID_RE, assertAgentId, assertMemoryId } from '../core/access-policy.ts';
import { memoryFilePath, resolveMemoryRoot } from '../core/paths.ts';
import {
  ensureSafeSubdir,
  isFatalIoError,
  readFileVerified,
  realPath,
  writeExclusive,
} from '../core/fs-safe.ts';
import { parseMemory, serializeMemory } from './frontmatter.ts';
import { sha256 } from '../core/hash.ts';
import type { MemoryMeta, MemoryRecord } from '../core/memory-types.ts';

/** A file that exists in the memory directory but cannot be trusted as a card. */
export interface StoreIssue {
  file: string;
  reason: string;
}

/** Injection point for tests: how bytes for one file are obtained. */
export type ReadBytes = (path: string) => Buffer;

export interface ScanResult {
  records: MemoryRecord[];
  issues: StoreIssue[];
}

export class LocalMemoryStore {
  readonly root: string;
  readonly agentId: string;

  constructor(root: string | undefined, agentId: string) {
    const resolved = resolveMemoryRoot(root);
    // Canonicalise once so a junctioned parent cannot make two spellings of the
    // same tree look like two different roots.
    this.root = existsSync(resolved) ? realPath(resolved) : resolved;
    this.agentId = assertAgentId(agentId);
  }

  /**
   * Resolve `root/agents/<id>/memories`, refusing any linked component.
   * Returns null when the tree does not exist and `create` is false.
   */
  private layout(create: boolean): { agentDir: string; memoriesDir: string } | null {
    if (!existsSync(this.root)) {
      if (!create) return null;
      mkdirSync(this.root, { recursive: true });
    }

    const agentDir = ensureSafeSubdir(this.root, ['agents', this.agentId], create);
    if (!agentDir) return null;
    const memoriesDir = ensureSafeSubdir(
      this.root,
      ['agents', this.agentId, 'memories'],
      create,
    );
    if (!memoriesDir) return null;

    return { agentDir, memoriesDir };
  }

  /** Create the agent's directory skeleton. Idempotent. */
  init(): void {
    this.layout(true);
  }

  /** The agent's own directory, with the link checks applied. Creates it if missing. */
  agentDirPath(): string {
    const result = this.layout(true);
    if (!result) throw new SecurityError('could not initialise the memory layout');
    return result.agentDir;
  }

  /**
   * Path of the verified memories directory. Read-only: it never creates
   * anything, so calling it cannot turn a typo into a directory tree.
   */
  memoriesDirPath(): string {
    const result = this.layout(false);
    if (!result) {
      throw new NotFoundError(
        `memory layout for agent ${this.agentId} does not exist yet; call init() first`,
      );
    }
    return result.memoriesDir;
  }

  exists(memoryId: string): boolean {
    const result = this.layout(false);
    if (!result) return false;
    return existsSync(memoryFilePath(this.root, this.agentId, memoryId));
  }

  /** Writes a new card. Throws `EEXIST` if the id is already taken. */
  write(meta: MemoryMeta, body: string): string {
    this.layout(true);
    const filePath = memoryFilePath(this.root, this.agentId, meta.id);
    writeExclusive(filePath, serializeMemory(meta, body));
    return filePath;
  }

  read(memoryId: string): MemoryRecord {
    assertMemoryId(memoryId);
    const result = this.layout(false);
    if (!result) {
      throw new NotFoundError(`memory ${memoryId} does not exist for agent ${this.agentId}`);
    }

    const filePath = memoryFilePath(this.root, this.agentId, memoryId);
    if (!existsSync(filePath)) {
      throw new NotFoundError(`memory ${memoryId} does not exist for agent ${this.agentId}`);
    }

    const record = this.parseRecord(filePath);
    if (record.meta.id !== memoryId) {
      throw new SecurityError(
        `memory file ${memoryId} claims id ${record.meta.id}; refusing to trust it`,
      );
    }
    return record;
  }

  /**
   * Walk the directory and return every trustworthy card plus a report of files
   * that were skipped. A renamed or truncated file is reported, never silently
   * indexed under a wrong id — an index entry that disagrees with its file is
   * how "memory aliasing" starts.
   */
  scan(read: ReadBytes = readFileVerified): ScanResult {
    const result = this.layout(false);
    if (!result) return { records: [], issues: [] };

    const records: MemoryRecord[] = [];
    const issues: StoreIssue[] = [];

    const names = readdirSync(result.memoriesDir)
      .filter((entry) => entry.endsWith('.md'))
      .sort();

    for (const name of names) {
      const expectedId = name.slice(0, -3);
      if (!MEMORY_ID_RE.test(expectedId)) {
        issues.push({ file: name, reason: 'filename is not a valid memory id' });
        continue;
      }
      try {
        const record = this.parseRecord(join(result.memoriesDir, name), read);
        if (record.meta.id !== expectedId) {
          issues.push({
            file: name,
            reason: `front matter id ${record.meta.id} does not match filename ${expectedId}`,
          });
          continue;
        }
        records.push(record);
      } catch (error) {
        // A file we cannot read is not evidence that the memory is gone. Abort
        // the whole scan so no partial list can be written over the old index.
        if (isFatalIoError(error)) throw error;
        issues.push({ file: name, reason: error instanceof Error ? error.message : String(error) });
      }
    }

    records.sort((left, right) => {
      const byTime = right.meta.recordedAt.localeCompare(left.meta.recordedAt);
      return byTime !== 0 ? byTime : left.meta.id.localeCompare(right.meta.id);
    });

    return { records, issues };
  }

  /** Readable memories, newest first. Corrupt files are reported by `scan()`. */
  list(): MemoryRecord[] {
    return this.scan().records;
  }

  /**
   * Deletion always reads the record first: ownership is verified before
   * anything leaves the disk, and the read path itself rejects links.
   */
  remove(memoryId: string): void {
    assertMemoryId(memoryId);
    const record = this.read(memoryId);
    const expected = memoryFilePath(this.root, this.agentId, memoryId);
    if (record.filePath !== expected) {
      throw new SecurityError('refusing to delete a file outside the expected path');
    }
    rmSync(record.filePath);
  }

  /**
   * Parse a file already known to be inside this agent's directory, reading it
   * through a handle so the bytes come from the file that was verified.
   */
  parseRecord(filePath: string, read: ReadBytes = readFileVerified): MemoryRecord {
    const bytes = read(filePath);
    const { meta, body } = parseMemory(bytes.toString('utf8'), filePath);
    if (meta.agentId !== this.agentId) {
      throw new SecurityError(
        `memory file belongs to agent ${meta.agentId}, but store is for ${this.agentId}`,
      );
    }
    // The digest comes from the same bytes that were parsed, so a file changed
    // between "parse" and "hash" cannot produce a mismatched index entry.
    return { meta, body, filePath, digest: sha256(bytes) };
  }
}

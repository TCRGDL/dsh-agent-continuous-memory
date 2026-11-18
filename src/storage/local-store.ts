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

import { existsSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { NotFoundError, SecurityError, UntrustedFileError } from '../core/errors.ts';
import { assertAgentId, assertMemoryId } from '../core/access-policy.ts';
import { memoryFilePath, resolveMemoryRoot } from '../core/paths.ts';
import {
  DIR_MODE,
  ensureRootDir,
  ensureSafeSubdir,
  readFileVerified,
  writeExclusive,
} from '../core/fs-safe.ts';
import type { FileIdentity } from '../core/fs-safe.ts';
import { nodeFsOps } from '../core/fsops.ts';
import type { FsOpsV1b } from '../core/fsops.ts';
import { parseStoredCard, serializeMemory } from './frontmatter.ts';
import { scanMemories } from './scan.ts';
import type { ScanResult } from './scan.ts';
import { sha256 } from '../core/hash.ts';
import { syncDirectory } from '../core/fs-safe.ts';
import { assertStoreWriteCapability } from './write-authorization.ts';
import type { StoreWriteCapability } from './write-authorization.ts';
import type { MemoryRecord, StoredMeta } from '../core/memory-types.ts';

export type { ScanResult, StoreIssue } from './scan.ts';

export class LocalMemoryStore {
  readonly root: string;
  readonly agentId: string;
  /** Filesystem seam; production uses node:fs, tests may inject faults. */
  readonly fsOps: FsOpsV1b;

  constructor(root: string | undefined, agentId: string, options: { fsOps?: FsOpsV1b } = {}) {
    this.fsOps = options.fsOps ?? nodeFsOps;
    const resolved = resolveMemoryRoot(root);
    // Canonicalise once so a junctioned parent cannot make two spellings of the
    // same tree look like two different roots.
    this.root = existsSync(resolved) ? ensureRootDir(resolved) : resolved;
    this.agentId = assertAgentId(agentId);
  }

  /**
   * Resolve `root/agents/<id>/memories`, refusing any linked component.
   * Returns null when the tree does not exist and `create` is false.
   */
  private layout(create: boolean): { agentDir: string; memoriesDir: string } | null {
    if (!existsSync(this.root)) {
      if (!create) return null;
      this.fsOps.mkdir(this.root, DIR_MODE);
    }

    const agentDir = ensureSafeSubdir(this.root, ['agents', this.agentId], create, this.fsOps);
    if (!agentDir) return null;
    const memoriesDir = ensureSafeSubdir(
      this.root,
      ['agents', this.agentId, 'memories'],
      create,
      this.fsOps,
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

  /** Path for a memory id, validated, without reading anything. */
  memoryFilePathFor(memoryId: string): string {
    return memoryFilePath(this.root, this.agentId, memoryId);
  }

  /**
   * Quarantine directory for staged deletions. Excluded from scanning by
   * construction: `scan()` only ever reads `memories/`.
   */
  quarantineDirPath(create: boolean): string | null {
    return ensureSafeSubdir(this.root, ['agents', this.agentId, 'quarantine'], create, this.fsOps);
  }

  exists(memoryId: string): boolean {
    const result = this.layout(false);
    if (!result) return false;
    return existsSync(memoryFilePath(this.root, this.agentId, memoryId));
  }

  /**
   * Writes a new card. Throws `EEXIST` if the id is already taken.
   * Returns the file's identity so a failed follow-up step can roll it back
   * without ever deleting by path alone.
   */
  write(
    meta: StoredMeta,
    body: string,
    capability: StoreWriteCapability,
  ): { filePath: string; identity: FileIdentity | null } {
    assertStoreWriteCapability(this, this.root, this.agentId, capability);
    this.layout(true);
    const filePath = memoryFilePath(this.root, this.agentId, meta.id);
    const identity = writeExclusive(filePath, serializeMemory(meta, body), this.fsOps);
    return { filePath, identity };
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
      throw new UntrustedFileError(
        `memory file ${memoryId} claims id ${record.meta.id}; refusing to trust it`,
      );
    }
    return record;
  }

  /**
   * Walk the directory and return every trustworthy card plus a report of files
   * that were skipped. Filesystem errors abort the scan (see `scan.ts`), so a
   * partial result can never be mistaken for a complete one.
   */
  scan(): ScanResult {
    const result = this.layout(false);
    if (!result) return { records: [], issues: [] };
    return scanMemories(result.memoriesDir, this.agentId, undefined, this.fsOps);
  }

  /** Readable memories, newest first. Corrupt files are reported by `scan()`. */
  list(): MemoryRecord[] {
    return this.scan().records;
  }

  /**
   * Deletion always reads the record first: ownership is verified before
   * anything leaves the disk, and the read path itself rejects links.
   */
  remove(memoryId: string, capability: StoreWriteCapability): void {
    assertStoreWriteCapability(this, this.root, this.agentId, capability);
    assertMemoryId(memoryId);
    const record = this.read(memoryId);
    const expected = memoryFilePath(this.root, this.agentId, memoryId);
    if (record.filePath !== expected) {
      throw new SecurityError('refusing to delete a file outside the expected path');
    }
    this.fsOps.unlink(record.filePath);
    syncDirectory(this.fsOps, dirname(record.filePath));
  }

  /**
   * Parse a file already known to be inside this agent's directory, reading it
   * through a handle so the bytes come from the file that was verified.
   */
  parseRecord(filePath: string): MemoryRecord {
    const bytes = readFileVerified(filePath, filePath, this.fsOps);
    const { meta, body } = parseStoredCard(bytes.toString('utf8'), filePath);
    if (meta.agentId !== this.agentId) {
      throw new UntrustedFileError(
        `memory file belongs to agent ${meta.agentId}, but store is for ${this.agentId}`,
      );
    }
    // The digest comes from the same bytes that were parsed, so a file changed
    // between "parse" and "hash" cannot produce a mismatched index entry.
    return { meta, body, filePath, digest: sha256(bytes) };
  }
}

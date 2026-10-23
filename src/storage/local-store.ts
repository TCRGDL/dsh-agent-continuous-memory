/**
 * File-level storage for one agent.
 *
 * This layer knows nothing about kinds, validation or semantics — it reads and
 * writes Markdown files at paths it derives itself, and it re-checks ownership
 * after parsing. There is no parameter anywhere that names a *different* agent,
 * so "read agent B's file while holding agent A's store" is not expressible.
 */

import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { NotFoundError, SecurityError } from '../core/errors.ts';
import { assertAgentId, assertMemoryId } from '../core/access-policy.ts';
import { agentDir, agentMemoriesDir, memoryFilePath, resolveMemoryRoot } from '../core/paths.ts';
import { parseMemory, serializeMemory } from './frontmatter.ts';
import type { MemoryMeta, MemoryRecord } from '../core/memory-types.ts';

export class LocalMemoryStore {
  readonly root: string;
  readonly agentId: string;

  constructor(root: string | undefined, agentId: string) {
    this.root = resolveMemoryRoot(root);
    this.agentId = assertAgentId(agentId);
  }

  get dir(): string {
    return agentDir(this.root, this.agentId);
  }

  get memoriesDir(): string {
    return agentMemoriesDir(this.root, this.agentId);
  }

  /** Create the agent's directory skeleton. Idempotent. */
  init(): void {
    mkdirSync(this.memoriesDir, { recursive: true });
  }

  exists(memoryId: string): boolean {
    return existsSync(memoryFilePath(this.root, this.agentId, memoryId));
  }

  write(meta: MemoryMeta, body: string): string {
    const filePath = memoryFilePath(this.root, this.agentId, meta.id);
    mkdirSync(this.memoriesDir, { recursive: true });
    writeFileSync(filePath, serializeMemory(meta, body), { encoding: 'utf8' });
    return filePath;
  }

  read(memoryId: string): MemoryRecord {
    assertMemoryId(memoryId);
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

  /** All readable memories, newest first. Unparseable files fail loudly. */
  list(): MemoryRecord[] {
    if (!existsSync(this.memoriesDir)) return [];
    return readdirSync(this.memoriesDir)
      .filter((name) => name.endsWith('.md'))
      .sort()
      .map((name) => this.parseRecord(join(this.memoriesDir, name)))
      .sort((left, right) => {
        const byTime = right.meta.recordedAt.localeCompare(left.meta.recordedAt);
        return byTime !== 0 ? byTime : left.meta.id.localeCompare(right.meta.id);
      });
  }

  remove(memoryId: string): void {
    assertMemoryId(memoryId);
    const filePath = memoryFilePath(this.root, this.agentId, memoryId);
    if (!existsSync(filePath)) {
      throw new NotFoundError(`memory ${memoryId} does not exist for agent ${this.agentId}`);
    }
    rmSync(filePath);
  }

  /**
   * Parse a file already known to be inside this agent's directory. A file whose
   * front matter names another agent is treated as tampering, not imported.
   */
  parseRecord(filePath: string): MemoryRecord {
    const { meta, body } = parseMemory(readFileSync(filePath, { encoding: 'utf8' }), filePath);
    if (meta.agentId !== this.agentId) {
      throw new SecurityError(
        `memory file belongs to agent ${meta.agentId}, but store is for ${this.agentId}`,
      );
    }
    return { meta, body, filePath };
  }
}

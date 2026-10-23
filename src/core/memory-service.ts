/**
 * The memory service: the only thing the outside world should talk to.
 *
 * It validates input, allocates ids, and coordinates storage + index + policy.
 * It knows nothing about DSH, the CLI, or any host runtime — that keeps the
 * memory logic portable when the integration layer changes.
 */

import { randomBytes } from 'node:crypto';
import { PolicyError, ValidationError } from './errors.ts';
import { loadPolicy, requireCloudContext } from './access-policy.ts';
import { MEMORY_KINDS } from './memory-types.ts';
import type {
  CreateMemoryInput,
  MemoryIndex,
  MemoryKind,
  MemoryRecord,
  Policy,
} from './memory-types.ts';
import { LocalMemoryStore } from '../storage/local-store.ts';
import { rebuildIndex, searchStore } from '../indexing/indexer.ts';
import type { SearchHit } from '../indexing/indexer.ts';

const MAX_TITLE = 200;
const MAX_SOURCE_ID = 128;
const MAX_TAGS = 16;
const MAX_TAG = 48;

export interface MemoryServiceOptions {
  /** Memory root; defaults to `AGENT_MEMORY_ROOT` or `~/AgentMemory`. */
  root?: string;
  agentId: string;
  /** Injected policy (tests). Otherwise read from the memory root. */
  policy?: Policy;
}

function pad(value: number, width = 2): string {
  return String(value).padStart(width, '0');
}

/** `YYYYMMDD-HHMMSS` in UTC, the prefix used by every memory id. */
export function timestampPrefix(at: Date): string {
  const date = `${at.getUTCFullYear()}${pad(at.getUTCMonth() + 1)}${pad(at.getUTCDate())}`;
  const time = `${pad(at.getUTCHours())}${pad(at.getUTCMinutes())}${pad(at.getUTCSeconds())}`;
  return `${date}-${time}`;
}

function assertSingleLine(value: unknown, field: string, max: number): string {
  if (typeof value !== 'string') throw new ValidationError(`${field} must be a string`);
  const trimmed = value.trim();
  if (trimmed === '') throw new ValidationError(`${field} must not be empty`);
  if (trimmed.length > max) throw new ValidationError(`${field} is longer than ${max} characters`);
  if (/[\r\n]/.test(trimmed)) throw new ValidationError(`${field} must be a single line`);
  return trimmed;
}

export class MemoryService {
  readonly agentId: string;
  readonly root: string;
  readonly store: LocalMemoryStore;
  private policy: Policy;

  constructor(options: MemoryServiceOptions) {
    this.store = new LocalMemoryStore(options.root, options.agentId);
    this.agentId = this.store.agentId;
    this.root = this.store.root;
    this.policy = options.policy ?? loadPolicy(this.root);
  }

  /** Current authorization switches. Call `refreshPolicy()` after the user edits them. */
  get currentPolicy(): Policy {
    return { ...this.policy };
  }

  refreshPolicy(): Policy {
    this.policy = loadPolicy(this.root);
    return this.currentPolicy;
  }

  init(): void {
    this.store.init();
  }

  create(input: CreateMemoryInput): MemoryRecord {
    if (!MEMORY_KINDS.includes(input.kind)) {
      throw new ValidationError(`unknown kind: ${JSON.stringify(input.kind)}`);
    }
    const title = assertSingleLine(input.title, 'title', MAX_TITLE);
    const sourceId = assertSingleLine(input.sourceId, 'source_id', MAX_SOURCE_ID);
    const body = typeof input.body === 'string' ? input.body.replace(/\r\n/g, '\n').trim() : '';
    if (body === '') throw new ValidationError('body must not be empty');

    const tags = (input.tags ?? []).map((tag) => assertSingleLine(tag, 'tag', MAX_TAG));
    if (tags.length > MAX_TAGS) throw new ValidationError(`at most ${MAX_TAGS} tags are allowed`);

    let eventTime: string | null = null;
    if (input.eventTime !== undefined && input.eventTime !== null) {
      const parsed = new Date(input.eventTime);
      if (Number.isNaN(parsed.getTime())) {
        throw new ValidationError(`event_time is not a valid timestamp: ${input.eventTime}`);
      }
      eventTime = parsed.toISOString();
    }

    const now = input.recordedAt ?? new Date();
    let id = '';
    for (let attempt = 0; attempt < 5; attempt += 1) {
      const suffix = randomBytes(2).toString('hex').slice(0, 4);
      id = `mem-${timestampPrefix(now)}-${suffix}`;
      if (!this.store.exists(id)) break;
      if (attempt === 4) throw new ValidationError('could not allocate a unique memory id');
    }

    const meta = {
      id,
      agentId: this.agentId,
      kind: input.kind as MemoryKind,
      title,
      sourceId,
      eventTime,
      recordedAt: now.toISOString(),
      tags,
    };

    const filePath = this.store.write(meta, body);
    rebuildIndex(this.store);
    return { meta, body, filePath };
  }

  read(memoryId: string): MemoryRecord {
    return this.store.read(memoryId);
  }

  list(): MemoryRecord[] {
    return this.store.list();
  }

  remove(memoryId: string): void {
    this.store.remove(memoryId);
    rebuildIndex(this.store);
  }

  reindex(): MemoryIndex {
    return rebuildIndex(this.store);
  }

  search(query: string): SearchHit[] {
    return searchStore(this.store, query);
  }

  /**
   * Build the text block that would be sent to a model. Gated by the user's
   * policy: with `allowCloudContext: false` this throws instead of silently
   * putting memory text into a remote request.
   */
  contextForModel(memoryIds: readonly string[]): string {
    requireCloudContext(this.policy, 'building model context from memory');
    return memoryIds
      .map((id) => {
        const record = this.store.read(id);
        return `## ${record.meta.title}\n\n${record.body}`;
      })
      .join('\n\n');
  }

  /** Stage-4 placeholder: sharing needs an explicit switch and is not wired yet. */
  assertCanShare(): void {
    if (!this.policy.allowCrossAgentShare) {
      throw new PolicyError('cross-agent sharing is disabled by the user policy');
    }
  }
}

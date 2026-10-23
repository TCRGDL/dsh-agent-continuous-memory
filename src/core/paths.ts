/**
 * Where memory lives on disk. The only module allowed to decide paths.
 *
 * Default root is `~/AgentMemory`, deliberately outside any code checkout: a
 * `git clean`, a plugin upgrade or a re-clone must never be able to take years
 * of memory with it. `AGENT_MEMORY_ROOT` overrides it.
 */

import { isAbsolute, join, resolve } from 'node:path';
import { homedir } from 'node:os';
import { ValidationError } from './errors.ts';
import { assertAgentId, assertMemoryId, isInside } from './access-policy.ts';
import { SecurityError } from './errors.ts';

/** Default location: `~/AgentMemory`, deliberately outside any project tree. */
export function defaultMemoryRoot(): string {
  return join(homedir(), 'AgentMemory');
}

/**
 * Resolve the memory root. Precedence: explicit argument, env var, default.
 * The result is always absolute.
 */
export function resolveMemoryRoot(explicit?: string): string {
  const raw = explicit ?? process.env.AGENT_MEMORY_ROOT ?? defaultMemoryRoot();
  if (typeof raw !== 'string' || raw.trim() === '') {
    throw new ValidationError('memory root must be a non-empty path');
  }
  return isAbsolute(raw) ? resolve(raw) : resolve(process.cwd(), raw);
}

export function agentsRoot(root: string): string {
  return join(root, 'agents');
}

export function agentDir(root: string, agentId: string): string {
  assertAgentId(agentId);
  return join(agentsRoot(root), agentId);
}

export function agentMemoriesDir(root: string, agentId: string): string {
  return join(agentDir(root, agentId), 'memories');
}

export function agentIndexPath(root: string, agentId: string): string {
  return join(agentDir(root, agentId), 'index.json');
}

export function agentIdentityPath(root: string, agentId: string): string {
  return join(agentDir(root, agentId), 'identity.md');
}

export function agentCurrentPath(root: string, agentId: string): string {
  return join(agentDir(root, agentId), 'current.md');
}

export function policyPath(root: string): string {
  return join(root, 'policy', 'policy.json');
}

export function reviewOutboxPath(root: string): string {
  return join(root, 'review_outbox');
}

/**
 * Join a validated memory id onto the agent's own directory, then prove the
 * result is still inside it. The second check is belt-and-braces: the id regex
 * already forbids separators, but a future relaxation must not become a hole.
 */
export function memoryFilePath(root: string, agentId: string, memoryId: string): string {
  const dir = agentMemoriesDir(root, agentId);
  const file = join(dir, `${assertMemoryId(memoryId)}.md`);
  if (!isInside(dir, file)) {
    throw new SecurityError('resolved memory path escapes the agent directory');
  }
  return file;
}

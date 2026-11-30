import type { RepoContracts } from '../memory-repo/contracts.ts';
import { loadRepoContracts } from '../memory-repo/contracts.ts';
import { resolveSession } from './sessions.ts';
import type { PresetBinding } from './bindings.ts';
import type { SessionBinding } from './sessions.ts';
import type { RepoRecord } from '../memory-repo/types.ts';

export interface SessionContext {
  binding: SessionBinding;
  preset: PresetBinding;
  repo: RepoRecord;
  contracts: RepoContracts;
}

/**
 * The only normal entry point for Agent-scoped memory operations.
 * It fails closed when the host session has no binding or P0/P1 are missing.
 */
export function openSessionContext(
  presetBindingsPath: string,
  sessionsPath: string,
  host: string,
  sessionId: string,
): SessionContext {
  const resolved = resolveSession(presetBindingsPath, sessionsPath, host, sessionId);
  const contracts = loadRepoContracts(resolved.binding.repo_root);
  return { ...resolved, contracts };
}

/**
 * Minimal trusted persona-session context for v2 card writes.
 *
 * This is deliberately a narrow host-facing boundary, not a general-purpose
 * authorization flag: a context can only be built by reading the Agent's real
 * Workspace and Registry, and only for an active Persona that exists there.
 * `session_id` stays in memory and is never serialized.
 */

import { join } from 'node:path';
import { assertAgentId } from './access-policy.ts';
import { IntegrityError, NotFoundError, ValidationError } from './errors.ts';
import { ensureSafeSubdir, readFileVerified } from './fs-safe.ts';
import { sha256 } from './hash.ts';
import { resolveMemoryRoot } from './paths.ts';
import { parseWorkspace, parseWorkspaceRegistry } from '../backup/workspace.ts';
import type { WorkspaceRecord } from '../backup/workspace.ts';

const TRUSTED_SESSION = Symbol('agentmemory-trusted-session');
const PERSONA_ID_RE = /^[a-z0-9][a-z0-9_-]{0,31}$/;

export interface TrustedSession {
  readonly agentId: string;
  readonly personaId: string;
  readonly sessionId: string;
  readonly [TRUSTED_SESSION]: true;
}

export function assertTrustedSession(value: unknown): asserts value is TrustedSession {
  if (
    typeof value !== 'object' ||
    value === null ||
    (value as Partial<TrustedSession>)[TRUSTED_SESSION] !== true
  ) {
    throw new ValidationError('trusted session was not issued by createTrustedSession');
  }
}

export interface TrustedSessionInput {
  root?: string;
  agentId: string;
  personaId: string;
  sessionId: string;
}

export function createTrustedSession(input: TrustedSessionInput): TrustedSession {
  const root = resolveMemoryRoot(input.root);
  const agentId = assertAgentId(input.agentId);
  const personaId = input.personaId;
  if (typeof personaId !== 'string' || !PERSONA_ID_RE.test(personaId)) {
    throw new ValidationError(`invalid persona id: ${JSON.stringify(personaId)}`);
  }
  const sessionId = input.sessionId;
  if (typeof sessionId !== 'string' || sessionId.trim() === '' || sessionId.length > 256) {
    throw new ValidationError('session id must be a non-empty string of at most 256 characters');
  }

  const agentDir = ensureSafeSubdir(root, ['agents', agentId], false);
  if (agentDir === null) {
    throw new NotFoundError(`agent ${agentId} does not exist under this memory root`);
  }
  const workspacePath = join(agentDir, 'workspace.json');
  const workspaceBytes = readFileVerified(workspacePath, `workspace.json for ${agentId}`);
  const workspace: WorkspaceRecord = (() => {
    try {
      return parseWorkspace(workspaceBytes, agentId);
    } catch (error) {
      throw new IntegrityError(
        `workspace.json for ${agentId} is invalid: ` +
          `${error instanceof Error ? error.message : String(error)}`,
      );
    }
  })();
  if (workspace.agentId !== agentId) {
    throw new IntegrityError(`workspace.json belongs to ${workspace.agentId}, not ${agentId}`);
  }

  const registryPath = join(root, 'workspace-registry.json');
  const registry = (() => {
    try {
      return parseWorkspaceRegistry(readFileVerified(registryPath, 'workspace-registry.json'));
    } catch (error) {
      throw new IntegrityError(
        `workspace-registry.json is invalid: ` +
          `${error instanceof Error ? error.message : String(error)}`,
      );
    }
  })();
  const entry = registry.agents.get(agentId);
  if (entry === undefined) {
    throw new IntegrityError(`agent ${agentId} is not registered in workspace-registry.json`);
  }
  if (entry.workspaceSha256 !== sha256(workspaceBytes)) {
    throw new IntegrityError(`workspace.json for ${agentId} does not match its registry entry`);
  }

  const main = workspace.personas.find((persona) => persona.personaId === workspace.mainPersonaId);
  if (workspace.mainPersonaId !== 'main' || main === undefined || main.status !== 'active') {
    throw new IntegrityError(`workspace for ${agentId} must have an active main persona`);
  }
  const persona = workspace.personas.find((candidate) => candidate.personaId === personaId);
  if (persona === undefined) {
    throw new ValidationError(`persona ${personaId} does not exist in the workspace of ${agentId}`);
  }
  if (persona.status !== 'active') {
    throw new ValidationError(`persona ${personaId} is disabled and cannot create new cards`);
  }

  return Object.freeze({
    agentId,
    personaId,
    sessionId,
    [TRUSTED_SESSION]: true,
  }) as TrustedSession;
}

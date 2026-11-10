/**
 * Agent Workspace initialization and migration (stage 1a-7.2).
 *
 * The caller must already hold the root `AgentLock`; this module verifies that
 * instead of taking a lock itself. Initialization only creates the minimal
 * identity structure: a `workspace.json` with the fixed `main` persona, a
 * neutral `identity.md`, an empty `current.md` and an empty `memories/`.
 * It never writes a memory card, a relationship or a life event.
 *
 * Registry is a local consistency file: an entry is added only after the
 * workspace bytes exist and are re-read; a failure removes the files this
 * operation created, but never existing user data.
 */

import { mkdirSync, readdirSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { assertAgentId } from '../core/access-policy.ts';
import { IntegrityError, ValidationError } from '../core/errors.ts';
import {
  ensureSafeSubdir,
  lstatOrNull,
  readFileVerified,
  realPath,
  writeExclusive,
  writeFileAtomic,
} from '../core/fs-safe.ts';
import { sha256 } from '../core/hash.ts';
import type { AgentLock } from '../core/lock.ts';
import { resolveMemoryRoot } from '../core/paths.ts';
import { parseWorkspace, parseWorkspaceRegistry } from '../backup/workspace.ts';
import type { PersonaRecord, WorkspaceRecord, WorkspaceRegistryRecord } from '../backup/workspace.ts';

export interface WorkspaceInitOptions {
  root?: string;
  agentId: string;
  lock: AgentLock;
}

export interface WorkspaceInitResult {
  agentId: string;
  status: 'created' | 'already_initialized';
  agentDir: string;
  workspacePath: string;
  registryPath: string;
}

export interface WorkspaceMigrationResult {
  agentId: string;
  status: 'migrated' | 'adopted' | 'already_initialized';
  agentDir: string;
  workspacePath: string;
  registryPath: string;
}

const IDENTITY_SKELETON = [
  '# Identity',
  '',
  'This file is the agent’s own narrative of who it is.',
  'It is maintained by the agent and the user; it is not an identity credential.',
  '',
  '## Self-description',
  '',
  'No self-description has been formed yet.',
  '',
].join('\n');

const WORKSPACE_FORMAT = 'agentmemory-workspace';
const REGISTRY_FORMAT = 'agentmemory-workspace-registry';

function nowIso(): string {
  return new Date().toISOString();
}

function readWorkspaceFile(agentDir: string, agentId: string): Buffer | null {
  const path = join(agentDir, 'workspace.json');
  if (lstatOrNull(path) === null) return null;
  return readFileVerified(path, `workspace.json for ${agentId}`);
}

function readRegistry(rootReal: string): WorkspaceRegistryRecord | null {
  const path = join(rootReal, 'workspace-registry.json');
  if (lstatOrNull(path) === null) return null;
  const bytes = readFileVerified(path, 'workspace-registry.json');
  try {
    return parseWorkspaceRegistry(bytes);
  } catch (error) {
    throw new IntegrityError(
      `workspace-registry.json is invalid: ${error instanceof Error ? error.message : String(error)}`,
    );
  }
}

function serializeWorkspace(record: WorkspaceRecord): string {
  return `${JSON.stringify(
    {
      format: WORKSPACE_FORMAT,
      format_version: 1,
      agent_id: record.agentId,
      display_name: record.displayName,
      created_at: record.createdAt,
      template_version: record.templateVersion,
      main_persona_id: 'main',
      personas: record.personas.map((persona) => ({
        persona_id: persona.personaId,
        display_name: persona.displayName,
        status: persona.status,
        created_at: persona.createdAt,
        ...(persona.configRef === undefined ? {} : { config_ref: persona.configRef }),
      })),
    },
    null,
    2,
  )}\n`;
}

function serializeRegistry(registry: WorkspaceRegistryRecord): string {
  const agents: Record<string, Record<string, unknown>> = {};
  for (const [agentId, entry] of [...registry.agents.entries()].sort(([a], [b]) => a.localeCompare(b))) {
    agents[agentId] = {
      workspace_sha256: entry.workspaceSha256,
      initialized_at: entry.initializedAt,
      template_version: entry.templateVersion,
    };
  }
  return `${JSON.stringify(
    {
      format: REGISTRY_FORMAT,
      format_version: 1,
      updated_at: registry.updatedAt,
      agents,
    },
    null,
    2,
  )}\n`;
}

function mainPersona(agentId: string, createdAt: string): PersonaRecord {
  return {
    personaId: 'main',
    displayName: agentId,
    status: 'active',
    createdAt,
  };
}

function newWorkspaceRecord(agentId: string): WorkspaceRecord {
  const createdAt = nowIso();
  return {
    agentId,
    displayName: agentId,
    createdAt,
    templateVersion: 1,
    mainPersonaId: 'main',
    personas: [mainPersona(agentId, createdAt)],
  };
}

function agentDirOf(rootReal: string, agentId: string): string | null {
  return ensureSafeSubdir(rootReal, ['agents', agentId], false);
}

function listAgentDirs(rootReal: string): string[] {
  const agentsDir = ensureSafeSubdir(rootReal, ['agents'], false);
  if (agentsDir === null) return [];
  const dirs: string[] = [];
  for (const entry of readdirSync(agentsDir, { withFileTypes: true })) {
    if (!entry.isDirectory()) continue;
    assertAgentId(entry.name);
    dirs.push(entry.name);
  }
  return dirs;
}

/**
 * Refuse to create a registry while some other Agent already has a workspace:
 * that state is `registry_absent_with_workspace` and needs explicit adoption,
 * not a fresh registry that silently omits it.
 */
function assertNoUnregisteredWorkspaces(rootReal: string, exceptAgentId: string | null): void {
  for (const agentId of listAgentDirs(rootReal)) {
    if (agentId === exceptAgentId) continue;
    const dir = agentDirOf(rootReal, agentId);
    if (dir === null) continue;
    if (readWorkspaceFile(dir, agentId) !== null) {
      throw new IntegrityError(
        `agent ${agentId} has a workspace but workspace-registry.json is missing; ` +
          'refusing to create a registry that would silently omit it',
      );
    }
  }
}

function writeWorkspaceFiles(
  agentDir: string,
  record: WorkspaceRecord,
  preserveExisting: boolean,
): { workspacePath: string; workspaceBytes: Buffer; workspaceSha256: string } {
  const workspacePath = join(agentDir, 'workspace.json');
  const bytes = Buffer.from(serializeWorkspace(record), 'utf8');
  writeExclusive(workspacePath, bytes);
  const identityPath = join(agentDir, 'identity.md');
  if (!preserveExisting || lstatOrNull(identityPath) === null) {
    writeExclusive(identityPath, IDENTITY_SKELETON);
  }
  const currentPath = join(agentDir, 'current.md');
  if (!preserveExisting || lstatOrNull(currentPath) === null) {
    writeExclusive(currentPath, '');
  }
  const memoriesDir = join(agentDir, 'memories');
  if (lstatOrNull(memoriesDir) === null) mkdirSync(memoriesDir, { recursive: false });
  return { workspacePath, workspaceBytes: bytes, workspaceSha256: sha256(bytes) };
}

function updateRegistry(
  rootReal: string,
  agentId: string,
  workspaceSha256: string,
  templateVersion: number,
): string {
  const registry = readRegistry(rootReal);
  if (registry === null) {
    assertNoUnregisteredWorkspaces(rootReal, agentId);
  } else {
    for (const [existingId, entry] of registry.agents) {
      const dir = agentDirOf(rootReal, existingId);
      if (dir === null) {
        throw new IntegrityError(
          `workspace-registry.json references ${existingId} but its agent directory is missing`,
        );
      }
      const bytes = readWorkspaceFile(dir, existingId);
      if (bytes === null) {
        throw new IntegrityError(
          `workspace-registry.json references ${existingId} but its workspace.json is missing`,
        );
      }
      if (sha256(bytes) !== entry.workspaceSha256) {
        throw new IntegrityError(
          `workspace-registry.json entry for ${existingId} does not match its workspace.json`,
        );
      }
    }
  }

  const agents = new Map(registry?.agents ?? []);
  if (agents.has(agentId)) {
    throw new IntegrityError(`workspace-registry.json already contains an entry for ${agentId}`);
  }
  agents.set(agentId, {
    workspaceSha256,
    initializedAt: nowIso(),
    templateVersion,
  });
  const next: WorkspaceRegistryRecord = { updatedAt: nowIso(), agents };
  const registryPath = join(rootReal, 'workspace-registry.json');
  writeFileAtomic(rootReal, 'workspace-registry.json', serializeRegistry(next));
  const written = parseWorkspaceRegistry(readFileVerified(registryPath, 'workspace-registry.json'));
  const entry = written.agents.get(agentId);
  if (entry === undefined || entry.workspaceSha256 !== workspaceSha256) {
    throw new IntegrityError('workspace-registry.json was written but does not contain the new entry');
  }
  return registryPath;
}

function cleanupNewAgentDir(agentDir: string): void {
  try {
    rmSync(agentDir, { recursive: true, force: true });
  } catch {
    // Best-effort cleanup. The unregistered workspace is still fail-closed for
    // backup and can only be adopted explicitly.
  }
}

export function initAgentWorkspace(options: WorkspaceInitOptions): WorkspaceInitResult {
  const root = resolveMemoryRoot(options.root);
  options.lock.assertHeldFor(root);
  const rootReal = realPath(root);
  const agentId = assertAgentId(options.agentId);
  const registryPath = join(rootReal, 'workspace-registry.json');

  const existingDir = agentDirOf(rootReal, agentId);
  if (existingDir !== null) {
    const workspaceBytes = readWorkspaceFile(existingDir, agentId);
    if (workspaceBytes !== null) {
      try {
        parseWorkspace(workspaceBytes, agentId);
      } catch (error) {
        throw new IntegrityError(
          `workspace.json for agent ${agentId} is invalid: ` +
            `${error instanceof Error ? error.message : String(error)}`,
        );
      }
      const registry = readRegistry(rootReal);
      const entry = registry?.agents.get(agentId);
      if (entry !== undefined && entry.workspaceSha256 === sha256(workspaceBytes)) {
        return {
          agentId,
          status: 'already_initialized',
          agentDir: existingDir,
          workspacePath: join(existingDir, 'workspace.json'),
          registryPath,
        };
      }
    }
    throw new IntegrityError(
      `agent directory already exists for ${agentId}; use agent migrate for an existing legacy agent`,
    );
  }

  const registry = readRegistry(rootReal);
  if (registry?.agents.has(agentId)) {
    throw new IntegrityError(
      `workspace-registry.json already contains ${agentId} but the agent directory is missing`,
    );
  }
  if (registry === null) assertNoUnregisteredWorkspaces(rootReal, agentId);

  const agentsDir = ensureSafeSubdir(rootReal, ['agents'], true);
  if (agentsDir === null) throw new IntegrityError('could not create the agents directory');
  const agentDir = join(agentsDir, agentId);
  mkdirSync(agentDir);
  let registryAttempted = false;
  try {
    const record = newWorkspaceRecord(agentId);
    const written = writeWorkspaceFiles(agentDir, record, false);
    registryAttempted = true;
    updateRegistry(rootReal, agentId, written.workspaceSha256, record.templateVersion);
    return {
      agentId,
      status: 'created',
      agentDir,
      workspacePath: written.workspacePath,
      registryPath,
    };
  } catch (error) {
    if (!registryAttempted) cleanupNewAgentDir(agentDir);
    throw error;
  }
}

export function migrateAgentWorkspace(options: WorkspaceInitOptions): WorkspaceMigrationResult {
  const root = resolveMemoryRoot(options.root);
  options.lock.assertHeldFor(root);
  const rootReal = realPath(root);
  const agentId = assertAgentId(options.agentId);
  const registryPath = join(rootReal, 'workspace-registry.json');

  const agentDir = agentDirOf(rootReal, agentId);
  if (agentDir === null) {
    throw new IntegrityError(`agent directory does not exist for ${agentId}; use agent init first`);
  }

  const registry = readRegistry(rootReal);
  const entry = registry?.agents.get(agentId);
  const workspaceBytes = readWorkspaceFile(agentDir, agentId);

  if (workspaceBytes !== null) {
    const parsed = (() => {
      try {
        return parseWorkspace(workspaceBytes, agentId);
      } catch (error) {
        throw new IntegrityError(
          `workspace.json for agent ${agentId} is invalid: ` +
            `${error instanceof Error ? error.message : String(error)}`,
        );
      }
    })();
    if (entry !== undefined) {
      if (entry.workspaceSha256 !== sha256(workspaceBytes)) {
        throw new IntegrityError(
          `agent ${agentId} workspace.json does not match workspace-registry.json; refusing to repair`,
        );
      }
      return {
        agentId,
        status: 'already_initialized',
        agentDir,
        workspacePath: join(agentDir, 'workspace.json'),
        registryPath,
      };
    }
    // Valid workspace without a registry entry: explicit adoption is the only
    // path that may create the missing entry.
    updateRegistry(rootReal, agentId, sha256(workspaceBytes), parsed.templateVersion);
    return {
      agentId,
      status: 'adopted',
      agentDir,
      workspacePath: join(agentDir, 'workspace.json'),
      registryPath,
    };
  }

  if (entry !== undefined) {
    throw new IntegrityError(
      `agent ${agentId} is registered but has no workspace.json; refusing to recreate it`,
    );
  }

  const record = newWorkspaceRecord(agentId);
  const written = writeWorkspaceFiles(agentDir, record, true);
  // If the registry update fails, the new workspace stays unregistered. Backup
  // rejects that state and `agent migrate` can adopt it explicitly; deleting it
  // here could race with a registry write that actually landed.
  updateRegistry(rootReal, agentId, written.workspaceSha256, record.templateVersion);
  return {
    agentId,
    status: 'migrated',
    agentDir,
    workspacePath: written.workspacePath,
    registryPath,
  };
}

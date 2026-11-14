/**
 * Pure read-only Workspace / Registry inspection for the CLI.
 *
 * Nothing in this module creates directories, locks, indexes or repairs state.
 * Parsing reuses the same strict Workspace/Registry parsers and the same safe
 * path/read primitives as the writers.
 */

import { readdirSync } from 'node:fs';
import { join } from 'node:path';
import { assertAgentId } from '../core/access-policy.ts';
import { IntegrityError, ValidationError } from '../core/errors.ts';
import {
  ensureSafeSubdir,
  fileIdentity,
  lstatOrNull,
  readFileVerified,
  realPath,
} from '../core/fs-safe.ts';
import { sha256 } from '../core/hash.ts';
import { resolveMemoryRoot } from '../core/paths.ts';
import { parseWorkspace, parseWorkspaceRegistry } from '../backup/workspace.ts';
import type {
  PersonaRecord,
  WorkspaceRecord,
  WorkspaceRegistryRecord,
  WorkspaceState,
} from '../backup/workspace.ts';

export interface AgentInspection {
  agentId: string;
  state: WorkspaceState;
  directoryPresent: boolean;
  workspacePresent: boolean;
  workspace: WorkspaceRecord | null;
  diagnostics: string[];
}

export interface RootInspection {
  rootExists: boolean;
  rootState: 'root_absent' | 'initialized' | 'pre_workspace_root' | 'registry_absent_with_workspace';
  registryPresent: boolean;
  agents: AgentInspection[];
}

function readStable(path: string, label: string): Buffer {
  const before = fileIdentity(path);
  if (before === null) throw new ValidationError(`${label} does not exist`);
  const bytes = readFileVerified(path, label);
  const after = fileIdentity(path);
  if (
    after === null ||
    after.dev !== before.dev ||
    after.ino !== before.ino
  ) {
    throw new IntegrityError(`${label} changed while it was being inspected`);
  }
  return bytes;
}

function readRegistry(rootReal: string): WorkspaceRegistryRecord | null {
  const path = join(rootReal, 'workspace-registry.json');
  if (lstatOrNull(path) === null) return null;
  const bytes = readStable(path, 'workspace-registry.json');
  try {
    return parseWorkspaceRegistry(bytes);
  } catch (error) {
    throw new IntegrityError(
      `workspace-registry.json is invalid: ${error instanceof Error ? error.message : String(error)}`,
    );
  }
}

function agentDir(rootReal: string, agentId: string): string | null {
  return ensureSafeSubdir(rootReal, ['agents', agentId], false);
}

function inspectOne(
  rootReal: string,
  agentId: string,
  registry: WorkspaceRegistryRecord | null,
): AgentInspection {
  const dir = agentDir(rootReal, agentId);
  if (dir === null) {
    const registered = registry?.agents.has(agentId) === true;
    return {
      agentId,
      state: registered ? 'missing_workspace' : 'uninitialized',
      directoryPresent: false,
      workspacePresent: false,
      workspace: null,
      diagnostics: registered ? ['agent directory is missing'] : [],
    };
  }
  const workspacePath = join(dir, 'workspace.json');
  const workspaceExists = lstatOrNull(workspacePath) !== null;
  const entry = registry?.agents.get(agentId);
  let workspace: WorkspaceRecord | null = null;
  const diagnostics: string[] = [];
  if (workspaceExists) {
    const bytes = readStable(workspacePath, `workspace.json for ${agentId}`);
    try {
      workspace = parseWorkspace(bytes, agentId);
    } catch (error) {
      diagnostics.push(error instanceof Error ? error.message : String(error));
    }
    if (workspace !== null && registry !== null && entry !== undefined) {
      if (entry.workspaceSha256 !== sha256(bytes)) {
        diagnostics.push('workspace.json SHA-256 does not match workspace-registry.json');
      }
      if (entry.templateVersion !== workspace.templateVersion) {
        diagnostics.push('template_version does not match workspace-registry.json');
      }
    }
  }

  let state: WorkspaceState;
  if (workspaceExists && workspace === null) {
    state = 'corrupt_workspace';
  } else if (registry === null) {
    state = workspaceExists ? 'registry_absent_with_workspace' : 'uninitialized';
  } else if (entry === undefined) {
    state = workspaceExists ? 'unregistered_workspace' : 'uninitialized';
  } else if (!workspaceExists) {
    state = 'missing_workspace';
  } else if (workspace === null || diagnostics.length > 0) {
    state = 'corrupt_workspace';
  } else {
    state = 'initialized';
  }

  return {
    agentId,
    state,
    directoryPresent: true,
    workspacePresent: workspaceExists,
    workspace,
    diagnostics,
  };
}

function enumerateAgentIds(rootReal: string): string[] {
  const agentsDir = ensureSafeSubdir(rootReal, ['agents'], false);
  if (agentsDir === null) return [];
  const ids: string[] = [];
  for (const name of readdirSync(agentsDir)) {
    assertAgentId(name);
    const dir = ensureSafeSubdir(rootReal, ['agents', name], false);
    if (dir === null) {
      throw new IntegrityError(`agent entry vanished while scanning: ${name}`);
    }
    const stat = lstatOrNull(dir);
    if (stat === null || stat.isSymbolicLink() || !stat.isDirectory()) {
      throw new IntegrityError(`agent entry is not a real directory: ${name}`);
    }
    ids.push(name);
  }
  return ids.sort();
}

export function inspectRoot(root?: string): RootInspection {
  const resolved = resolveMemoryRoot(root);
  const rootStat = lstatOrNull(resolved);
  if (rootStat === null) {
    return {
      rootExists: false,
      rootState: 'root_absent',
      registryPresent: false,
      agents: [],
    };
  }
  if (!rootStat.isDirectory()) {
    throw new ValidationError(`memory root is not a directory: ${resolved}`);
  }
  const rootReal = realPath(resolved);
  const registry = readRegistry(rootReal);
  const dirIds = enumerateAgentIds(rootReal);
  const registryIds = registry === null ? [] : [...registry.agents.keys()];
  const ids = [...new Set([...dirIds, ...registryIds])].sort();
  const agents = ids.map((id) => inspectOne(rootReal, id, registry));
  const anyWorkspace = agents.some((agent) => agent.workspacePresent);
  const rootState: RootInspection['rootState'] =
    registry === null && anyWorkspace
      ? 'registry_absent_with_workspace'
      : registry === null
        ? 'pre_workspace_root'
        : 'initialized';
  if (registry === null && anyWorkspace) {
    for (const agent of agents) {
      if (agent.workspacePresent && agent.state !== 'corrupt_workspace') {
        agent.state = 'registry_absent_with_workspace';
      }
    }
  } else if (registry === null) {
    for (const agent of agents) {
      if (agent.state === 'uninitialized') agent.state = 'pre_workspace_root';
    }
  }
  return { rootExists: true, rootState, registryPresent: registry !== null, agents };
}

export function inspectAgent(root: string | undefined, agentId: string): RootInspection & {
  agent: AgentInspection;
} {
  const id = assertAgentId(agentId);
  const resolved = resolveMemoryRoot(root);
  const rootStat = lstatOrNull(resolved);
  if (rootStat === null) {
    const agent: AgentInspection = {
      agentId: id,
      state: 'uninitialized',
      directoryPresent: false,
      workspacePresent: false,
      workspace: null,
      diagnostics: ['memory root does not exist; no registered record was observed'],
    };
    return {
      rootExists: false,
      rootState: 'root_absent',
      registryPresent: false,
      agents: [agent],
      agent,
    };
  }
  if (!rootStat.isDirectory()) throw new ValidationError(`memory root is not a directory: ${resolved}`);
  const rootReal = realPath(resolved);
  const registry = readRegistry(rootReal);
  const agent = inspectOne(rootReal, id, registry);
  const rootState: RootInspection['rootState'] =
    registry === null && agent.workspacePresent
      ? 'registry_absent_with_workspace'
      : registry === null
        ? 'pre_workspace_root'
        : 'initialized';
  if (registry === null && agent.workspacePresent && agent.state !== 'corrupt_workspace') {
    agent.state = 'registry_absent_with_workspace';
  }
  else if (registry === null && agent.state === 'uninitialized') agent.state = 'pre_workspace_root';
  return {
    rootExists: true,
    rootState,
    registryPresent: registry !== null,
    agents: [agent],
    agent,
  };
}

export function personasOf(inspection: AgentInspection): PersonaRecord[] {
  if (inspection.state !== 'initialized' || inspection.workspace === null) {
    throw new IntegrityError(
      `cannot list personas: agent ${inspection.agentId} is ${inspection.state}` +
        (inspection.diagnostics.length === 0 ? '' : ` (${inspection.diagnostics.join('; ')})`),
    );
  }
  return [...inspection.workspace.personas];
}

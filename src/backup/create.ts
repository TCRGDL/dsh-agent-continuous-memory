/**
 * Root-wide consistent backup (stage 1a-6.2).
 *
 * The caller must already hold the root `AgentLock`; this module verifies that
 * instead of taking a lock itself (same rule as `MemoryService`). While it runs,
 * cooperative CLI writers are blocked by that lock — but the archive still
 * re-checks every source file's SHA-256 right before publishing, because a
 * same-privilege process is outside the lock's threat model.
 *
 * The whole operation is read-only with respect to the source tree: directory
 * checks use the non-creating resolver, and the deletion journal is read by
 * explicit path so a zero-memory agent is not given a `memories/` directory as a
 * side effect of being backed up.
 *
 * 1a has no persistent tombstones. The archive always contains a 0-byte
 * `snapshot/tombstones.jsonl` and a manifest that says the deletion ledger is
 * unavailable; it must never be described as a complete deletion history.
 */

import { mkdirSync, readdirSync } from 'node:fs';
import { basename, dirname, join, relative, resolve, sep } from 'node:path';
import { assertAgentId, assertMemoryId, parsePolicyText } from '../core/access-policy.ts';
import { IntegrityError, ValidationError } from '../core/errors.ts';
import {
  ensureSafeSubdir,
  fileIdentity,
  lstatOrNull,
  readFileVerified,
  realPath,
  removeIfSameFile,
  renameWithRetry,
  writeExclusive,
  type FileIdentity,
} from '../core/fs-safe.ts';
import { sha256 } from '../core/hash.ts';
import { statusOf } from '../core/meta.ts';
import type { AgentLock } from '../core/lock.ts';
import { nodeFsOps } from '../core/fsops.ts';
import type { FsOpsV1b } from '../core/fsops.ts';
import type { DeletionLedgerV3 } from './verify.ts';
import { resolveMemoryRoot } from '../core/paths.ts';
import { readDeletionJournalFile } from '../storage/deletion.ts';
import { readTombstoneSource } from '../storage/tombstone-ledger.ts';
import { scanMemories } from '../storage/scan.ts';
import { createZip } from '../review/zip.ts';
import { publishArchive } from './publish.ts';
import { verifyArchive } from './verify.ts';
import type { BackupManifest } from './verify.ts';
import { parseWorkspace, parseWorkspaceRegistry, workspaceSummary, emptyWorkspaceSummary } from './workspace.ts';
import type { WorkspaceRegistryRecord } from './workspace.ts';

export interface CreateBackupOptions {
  root?: string;
  outputPath: string;
  /** A live, unreleased lock for the same root. The caller owns its lifetime. */
  lock: AgentLock;
  /** Default 3; 2 is explicit compatibility mode. */
  formatVersion?: 2 | 3;
  /** Test injection; production defaults to nodeFsOps. */
  fsOps?: FsOpsV1b;
  /** Test-only verifier seam; production defaults to verifyArchive. */
  verify?: typeof verifyArchive;
}

interface SourceFile {
  name: string;
  data: Buffer;
  /** Absolute path re-checked before publishing; empty for synthesized bytes. */
  sourcePath: string;
  sha256: string;
  /** When true the source must remain absent until publish. */
  expectAbsent?: boolean;
}

const ALLOWED_ROOT_ENTRIES = new Set([
  'agents',
  'policy',
  'backups',
  'review_outbox',
  '.lock',
  'workspace-registry.json',
  'tombstones.jsonl',
]);
const ALLOWED_AGENT_ENTRIES = new Set([
  'memories',
  'quarantine',
  'deletion-journal.json',
  'index.json',
  'identity.md',
  'current.md',
  'workspace.json',
  'deletion-active.json',
]);
const ALLOWED_POLICY_ENTRIES = new Set(['policy.json']);

function readIfPresent(path: string): Buffer | null {
  if (lstatOrNull(path) === null) return null;
  return readFileVerified(path, `backup source ${basename(path)}`);
}

/**
 * Resolve a directory that must already exist and be a real directory inside
 * the memory root. `ensureSafeSubdir` rejects symlinks, junctions, aliases and
 * escapes, and with `create=false` it never creates anything.
 */
function existingDir(rootReal: string, parts: string[], label: string): string | null {
  const dir = ensureSafeSubdir(rootReal, parts, false);
  if (dir === null) return null;
  const stat = lstatOrNull(dir);
  if (stat === null || !stat.isDirectory()) {
    throw new ValidationError(`${label} is not a directory: ${dir}`);
  }
  return dir;
}

function listAgents(rootReal: string): Array<{ agentId: string; path: string }> {
  const dir = existingDir(rootReal, ['agents'], 'agents directory');
  if (dir === null) return [];

  const agents: Array<{ agentId: string; path: string }> = [];
  for (const entry of readdirSync(dir, { withFileTypes: true }).sort((a, b) =>
    a.name.localeCompare(b.name),
  )) {
    const agentId = assertAgentId(entry.name);
    const agentPath = existingDir(rootReal, ['agents', agentId], `agent ${agentId}`);
    if (agentPath === null) throw new IntegrityError(`agent directory vanished: ${entry.name}`);
    agents.push({ agentId, path: agentPath });
  }
  return agents;
}

function checkAgentEntries(agentPath: string, agentId: string): void {
  for (const entry of readdirSync(agentPath)) {
    if (!ALLOWED_AGENT_ENTRIES.has(entry)) {
      throw new ValidationError(`unknown authoritative entry in agent ${agentId}: ${entry}`);
    }
  }
}

function assertNoPendingDeletions(
  rootReal: string,
  agentId: string,
  agentPath: string,
): void {
  const journal = join(agentPath, 'deletion-journal.json');
  const records = readDeletionJournalFile(journal);
  if (records.length > 0) {
    throw new IntegrityError(
      `agent ${agentId} has ${records.length} unresolved deletion record(s); refusing to back up ` +
        'a store with a half-finished transaction',
      records.map((record) => `${record.memoryId} (${record.phase})`),
    );
  }

  const marker = join(agentPath, 'deletion-active.json');
  if (lstatOrNull(marker) !== null) {
    throw new IntegrityError(
      `agent ${agentId} has an active deletion marker; refusing to back up`,
      [marker],
    );
  }

  const quarantine = existingDir(rootReal, ['agents', agentId, 'quarantine'], `quarantine ${agentId}`);
  if (quarantine !== null) {
    const entries = readdirSync(quarantine);
    if (entries.length > 0) {
      throw new IntegrityError(
        `agent ${agentId} still has ${entries.length} quarantined file(s); refusing to back up`,
        entries,
      );
    }
  }
}

/**
 * Backup-specific strict listing: every directory entry must be a plain
 * `{memory_id}.md` file. `scanMemories` deliberately ignores non-markdown files
 * for daily search; a backup must not silently omit them.
 */
function listMemoryFiles(memoriesDir: string, agentId: string): string[] {
  const files: string[] = [];
  for (const entry of readdirSync(memoriesDir, { withFileTypes: true }).sort((a, b) =>
    a.name.localeCompare(b.name),
  )) {
    const path = join(memoriesDir, entry.name);
    if (!entry.name.endsWith('.md')) {
      throw new ValidationError(
        `unknown file in memories/ of agent ${agentId}: ${entry.name} (only <memory_id>.md is allowed)`,
      );
    }
    assertMemoryId(entry.name.slice(0, -3));
    const stat = lstatOrNull(path);
    if (stat === null) throw new IntegrityError(`memory file vanished: ${path}`);
    if (stat.isSymbolicLink() || !stat.isFile()) {
      throw new IntegrityError(`memory entry is not a plain file: ${path}`);
    }
    files.push(path);
  }
  return files;
}

function collectAgent(
  rootReal: string,
  agent: { agentId: string; path: string },
  sources: SourceFile[],
  registry: WorkspaceRegistryRecord | null,
  workspaceBytes: Buffer | null,
): BackupManifest['agents'][number] {
  const { agentId, path: agentPath } = agent;
  checkAgentEntries(agentPath, agentId);
  assertNoPendingDeletions(rootReal, agentId, agentPath);

  let workspace: BackupManifest['agents'][number]['workspace'];
  let workspacePersonas: Set<string> | null = null;
  if (registry === null) {
    // Pre-workspace root: no agent may already have a workspace file. The caller
    // checks this before calling us, so the state is a safe transition marker.
    workspace = emptyWorkspaceSummary('pre_workspace_root');
  } else if (workspaceBytes === null) {
    if (registry.agents.has(agentId)) {
      throw new IntegrityError(
        `agent ${agentId} is registered but its workspace.json is missing; refusing to treat it as legacy`,
      );
    }
    workspace = emptyWorkspaceSummary('uninitialized');
  } else {
    const entry = registry.agents.get(agentId);
    if (entry === undefined) {
      throw new IntegrityError(
        `agent ${agentId} has workspace.json but is not registered in workspace-registry.json`,
      );
    }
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
    const digest = sha256(workspaceBytes);
    if (digest !== entry.workspaceSha256) {
      throw new IntegrityError(
        `agent ${agentId} workspace.json does not match the hash recorded in workspace-registry.json`,
      );
    }
    workspace = workspaceSummary(parsed);
    workspacePersonas = new Set(parsed.personas.map((persona) => persona.personaId));
    sources.push({
      name: `snapshot/agents/${agentId}/workspace.json`,
      data: workspaceBytes,
      sourcePath: join(agentPath, 'workspace.json'),
      sha256: digest,
    });
  }

  let legacy = 0;
  let v1 = 0;
  let v2 = 0;
  const statusCounts: Record<string, number> = { active: 0, superseded: 0, archived: 0 };
  const memoriesDir = existingDir(rootReal, ['agents', agentId, 'memories'], `memories ${agentId}`);
  if (memoriesDir !== null) {
    const files = listMemoryFiles(memoriesDir, agentId);
    const scan = scanMemories(memoriesDir, agentId);
    if (scan.issues.length > 0) {
      throw new IntegrityError(
        `agent ${agentId} has ${scan.issues.length} unreadable or untrusted card(s); ` +
          'refusing to create a backup that silently omits them',
        scan.issues.map((issue) => `${issue.file}: ${issue.reason} (${issue.severity})`),
      );
    }
    if (scan.records.length !== files.length) {
      throw new IntegrityError(
        `agent ${agentId}: ${files.length} card file(s) on disk but only ${scan.records.length} ` +
          'could be read; refusing to publish an incomplete backup',
      );
    }
    for (const record of scan.records) {
      const bytes = readFileVerified(record.filePath, `card ${record.meta.id}`);
      sources.push({
        name: `snapshot/agents/${agentId}/memories/${record.meta.id}.md`,
        data: bytes,
        sourcePath: record.filePath,
        sha256: sha256(bytes),
      });
      if (record.meta.schemaVersion === 2) {
        if (workspacePersonas === null || !workspacePersonas.has(record.meta.personaId)) {
          throw new IntegrityError(
            `v2 card ${record.meta.id} references persona ${record.meta.personaId}, ` +
              `which is not present in the workspace of ${agentId}`,
          );
        }
        v2 += 1;
      } else if (record.meta.schemaVersion === 1) v1 += 1;
      else legacy += 1;
      const status = statusOf(record.meta);
      statusCounts[status] = (statusCounts[status] ?? 0) + 1;
    }
  }

  for (const name of ['identity.md', 'current.md'] as const) {
    const path = join(agentPath, name);
    const bytes = readIfPresent(path);
    if (bytes !== null) {
      sources.push({
        name: `snapshot/agents/${agentId}/${name}`,
        data: bytes,
        sourcePath: path,
        sha256: sha256(bytes),
      });
    }
  }

  return {
    agent_id: agentId,
    memory_count: legacy + v1 + v2,
    legacy_count: legacy,
    v1_count: v1,
    v2_count: v2,
    status_counts: statusCounts,
    workspace,
  };
}

function recheckSources(
  sources: readonly SourceFile[],
  ops: FsOpsV1b,
  rootReal: string,
): void {
  for (const source of sources) {
    if (source.expectAbsent) {
      if (lstatOrNull(source.sourcePath, ops) !== null) {
        throw new IntegrityError(
          `source appeared during backup: ${source.sourcePath}; refusing to publish a mixed snapshot`,
        );
      }
      continue;
    }
    if (source.sourcePath === '') continue;
    if (source.name === 'snapshot/tombstones.jsonl') {
      const current = readTombstoneSource(rootReal, ops);
      if (current.bytes.length !== source.data.length || sha256(current.bytes) !== source.sha256) {
        throw new IntegrityError(
          `source changed during backup: ${source.sourcePath}; refusing to publish a mixed snapshot`,
        );
      }
      continue;
    }
    const current = readFileVerified(source.sourcePath, `backup source ${source.name}`, ops);
    if (sha256(current) !== source.sha256) {
      throw new IntegrityError(
        `source changed during backup: ${source.sourcePath}; refusing to publish a mixed snapshot`,
      );
    }
  }
}


export function createRootBackup(options: CreateBackupOptions): BackupManifest {
  const root = resolveMemoryRoot(options.root);
  options.lock.assertHeldFor(root);
  const rootReal = realPath(root);

  for (const entry of readdirSync(rootReal)) {
    if (!ALLOWED_ROOT_ENTRIES.has(entry)) {
      throw new ValidationError(`unknown authoritative entry in memory root: ${entry}`);
    }
  }

  const sources: SourceFile[] = [];

  const registryPath = join(rootReal, 'workspace-registry.json');
  const registryBytes = readIfPresent(registryPath);
  let registry: WorkspaceRegistryRecord | null = null;
  if (registryBytes !== null) {
    try {
      registry = parseWorkspaceRegistry(registryBytes);
    } catch (error) {
      throw new IntegrityError(
        `workspace-registry.json is invalid: ${error instanceof Error ? error.message : String(error)}`,
      );
    }
    sources.push({
      name: 'snapshot/workspace-registry.json',
      data: registryBytes,
      sourcePath: registryPath,
      sha256: sha256(registryBytes),
    });
  }

  const agentList = listAgents(rootReal);
  const workspaceByAgent = new Map<string, Buffer | null>();
  for (const agent of agentList) {
    workspaceByAgent.set(agent.agentId, readIfPresent(join(agent.path, 'workspace.json')));
  }
  if (registry === null) {
    for (const [agentId, bytes] of workspaceByAgent) {
      if (bytes !== null) {
        throw new IntegrityError(
          `agent ${agentId} has workspace.json but workspace-registry.json is missing; ` +
            'refusing to guess whether this is an initialized agent or a lost registry',
        );
      }
    }
  }

  const agents = agentList.map((agent) =>
    collectAgent(rootReal, agent, sources, registry, workspaceByAgent.get(agent.agentId) ?? null),
  );

  if (registry !== null) {
    for (const agentId of registry.agents.keys()) {
      if (!workspaceByAgent.has(agentId)) {
        throw new IntegrityError(
          `workspace-registry.json references agent ${agentId} but its directory does not exist`,
        );
      }
    }
  }

  // `policy/` must be a real directory inside the root, and its only permitted
  // entry is policy.json. A linked directory would let the backup read files
  // from outside the memory root.
  let policyIncluded = false;
  const policyDir = existingDir(rootReal, ['policy'], 'policy directory');
  if (policyDir !== null) {
    for (const entry of readdirSync(policyDir)) {
      if (!ALLOWED_POLICY_ENTRIES.has(entry)) {
        throw new ValidationError(`unknown file in policy directory: ${entry}`);
      }
    }
    const file = join(policyDir, 'policy.json');
    const policyBytes = readIfPresent(file);
    if (policyBytes !== null) {
      parsePolicyText(policyBytes.toString('utf8'));
      policyIncluded = true;
      sources.push({
        name: 'snapshot/policy/policy.json',
        data: policyBytes,
        sourcePath: file,
        sha256: sha256(policyBytes),
      });
    }
  }

  const formatVersion = options.formatVersion ?? 3;
  if (formatVersion !== 2 && formatVersion !== 3) {
    throw new ValidationError('backup formatVersion must be 2 or 3');
  }
  const fsOps = options.fsOps ?? nodeFsOps;
  const ledgerPath = join(rootReal, 'tombstones.jsonl');
  const ledgerSource = readTombstoneSource(rootReal, fsOps);
  if (formatVersion === 2 && ledgerSource.ledger.records.length > 0) {
    throw new IntegrityError(
      'backup v2 cannot represent a non-empty root tombstone ledger; refusing to discard deletion history',
    );
  }
  const ledgerBytes = formatVersion === 3 ? ledgerSource.bytes : Buffer.alloc(0);
  sources.push({
    name: 'snapshot/tombstones.jsonl',
    data: ledgerBytes,
    sourcePath: ledgerPath,
    sha256: sha256(ledgerBytes),
    ...(ledgerSource.present ? {} : { expectAbsent: true }),
  });

  recheckSources(sources, fsOps, rootReal);

  const payload = sources
    .map((source) => ({
      name: source.name,
      data: source.data,
      bytes: source.data.length,
      sha256: source.sha256,
    }))
    .sort((left, right) => left.name.localeCompare(right.name));

  const durability = fsOps.durability().dirSync === 'supported' ? 'dir_sync' : 'file_fsync_only';
  const ledgerMeta: DeletionLedgerV3 = {
    status: 'included',
    complete: true,
    tombstone_count: formatVersion === 3 ? ledgerSource.ledger.records.length : 0,
    path: 'snapshot/tombstones.jsonl',
    bytes: ledgerBytes.length,
    sha256: sha256(ledgerBytes),
    ledger_durability: durability,
  };

  const manifest: BackupManifest = {
    format: 'agentmemory-backup',
    format_version: formatVersion,
    created_at: new Date().toISOString(),
    snapshot_scope: 'memory_root',
    snapshot_mode: 'exclusive_root_lock',
    agents,
    files: payload.map((entry) => ({ path: entry.name, bytes: entry.bytes, sha256: entry.sha256 })),
    indexes: 'omitted_rebuild_on_restore',
    runtime_lock: 'omitted',
    policy: { included: policyIncluded, restore_requires_explicit_opt_in: true },
    deletion_ledger:
      formatVersion === 3
        ? ledgerMeta
        : { status: 'unavailable_in_1a', complete: false, tombstone_count: 0 },
    attachments: 'not_supported_in_1a',
    workspace_registry: registryBytes === null ? 'absent' : 'present',
  };

  const buffer = createZip([
    { name: 'manifest.json', data: Buffer.from(`${JSON.stringify(manifest, null, 2)}\n`, 'utf8') },
    ...payload.map((entry) => ({ name: entry.name, data: entry.data })),
  ]);

  const report = (options.verify ?? verifyArchive)(buffer, 'agentmemory-backup');
  if (!report.valid) {
    throw new IntegrityError(
      'the generated backup failed its own verification and was not written',
      report.errors,
    );
  }

  // Narrow the window where the lock could have been broken after the source
  // re-check: publishing an archive nobody holds the lock for would be a lie.
  options.lock.assertHeldFor(root);

  const target = resolve(options.outputPath);
  const rel = relative(rootReal, target);
  if (
    !rel.startsWith('..') &&
    (rel === 'agents' ||
      rel.startsWith(`agents${sep}`) ||
      rel === 'policy' ||
      rel.startsWith(`policy${sep}`) ||
      rel === 'tombstones.jsonl' ||
      rel === 'workspace-registry.json')
  ) {
    throw new ValidationError(
      'backup output must not overwrite the root tombstone ledger, agents/, policy/ or the registry file',
    );
  }
  mkdirSync(dirname(target), { recursive: true });
  publishArchive(target, buffer);
  return manifest;
}

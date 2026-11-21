/**
 * Single-agent portable export (stage 1a-6.3).
 *
 * Deliberately a read-only, lock-free operation:
 *
 *   - it never calls `MemoryService.init()`/`ensureRecovered()` and never writes
 *     to the source tree (a missing `memories/` stays missing);
 *   - if a writer holds the root lock at the start or at the final check, the
 *     export aborts with a retryable error;
 *   - two full scans must agree on ids, digests, formats and file identities,
 *     so an observable write during the export aborts instead of producing a
 *     mixed snapshot.
 *
 * The output is JSONL with each card's *stored* meta, never the legacy
 * compatibility projection: an old card must not be exported as if it were v1.
 */

import { readdirSync } from 'node:fs';
import { basename, dirname, join, relative, resolve } from 'node:path';
import {
  assertAgentId,
  assertMemoryId,
} from '../core/access-policy.ts';
import { IntegrityError, LockError, ValidationError } from '../core/errors.ts';
import {
  ensureSafeSubdir,
  fileIdentity,
  lstatOrNull,
  readFileVerified,
  realPath,
} from '../core/fs-safe.ts';
import { sha256 } from '../core/hash.ts';
import { lockStatus } from '../core/lock.ts';
import type { LockStatus } from '../core/lock.ts';
import type { StoredMeta, V2Meta } from '../core/memory-types.ts';
import { parseStoredCard } from '../storage/frontmatter.ts';
import { parseWorkspace, parseWorkspaceRegistry } from './workspace.ts';
import type { WorkspaceRecord } from './workspace.ts';
import { resolveMemoryRoot } from '../core/paths.ts';
import { readDeletionJournalFile } from '../storage/deletion.ts';
import { readTombstoneSource } from '../storage/tombstone-ledger.ts';
import { createZip } from '../review/zip.ts';
import { publishArchive } from './publish.ts';
import { verifyArchive } from './verify.ts';
import type { DeletionLedgerV3, ExportManifest } from './verify.ts';
import { nodeFsOps } from '../core/fsops.ts';
import type { FsOpsV1b } from '../core/fsops.ts';

export interface CreateExportOptions {
  root?: string;
  agentId: string;
  outputPath: string;
  /** Default 3; 2 is explicit compatibility mode. */
  formatVersion?: 2 | 3;
  /** Test injection; production defaults to nodeFsOps. */
  fsOps?: FsOpsV1b;
  /** Test-only verifier seam; production defaults to verifyArchive. */
  verify?: typeof verifyArchive;
}

type CardMeta = StoredMeta | V2Meta;

interface SnapshotRecord {
  id: string;
  format: 'legacy' | 'v1' | 'v2';
  meta: CardMeta;
  body: string;
  digest: string;
  dev: bigint;
  ino: bigint;
}

type LockProbe = (root: string) => LockStatus;
let probeLockStatus: LockProbe = lockStatus;

/**
 * Test-only dependency seam. Deliberately **not** re-exported from
 * `src/index.ts`: the public API stays `CreateExportOptions`-only, while tests
 * can drive the late lock checks deterministically.
 */
export function __setExportLockProbeForTests(probe: LockProbe | null): void {
  probeLockStatus = probe ?? lockStatus;
}

function assertUnlocked(root: string): void {
  const status = probeLockStatus(root);
  if (!status.held) return;
  const holder = status.info
    ? `pid ${status.info.pid} since ${status.info.acquiredAt}`
    : status.problem ?? 'an unreadable lock file';
  throw new LockError(
    `memory root is locked (${holder}); export is an optimistic read and aborts ` +
      'while a writer holds the root lock — retry after it exits',
    [status.path],
  );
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
      `agent ${agentId} has ${records.length} unresolved deletion record(s); refusing to export ` +
        'a store with a half-finished transaction',
      records.map((record) => `${record.memoryId} (${record.phase})`),
    );
  }

  const marker = join(agentPath, 'deletion-active.json');
  if (lstatOrNull(marker) !== null) {
    throw new IntegrityError(`agent ${agentId} has an active deletion marker; refusing to export`);
  }

  const quarantine = ensureSafeSubdir(rootReal, ['agents', agentId, 'quarantine'], false);
  if (quarantine !== null) {
    const entries = readdirSync(quarantine);
    if (entries.length > 0) {
      throw new IntegrityError(
        `agent ${agentId} still has ${entries.length} quarantined file(s); refusing to export`,
        entries,
      );
    }
  }
}

/** Strict listing: only `<memory_id>.md` plain files, mirroring the backup rule. */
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

function cardStatus(meta: CardMeta): string {
  return meta.schemaVersion === 0 ? 'active' : meta.status;
}

interface WorkspaceCache {
  value: WorkspaceRecord | null;
}

function loadWorkspaceForV2(
  rootReal: string,
  agentId: string,
  cache: WorkspaceCache,
): WorkspaceRecord {
  if (cache.value !== null) return cache.value;
  const agentDir = ensureSafeSubdir(rootReal, ['agents', agentId], false);
  if (agentDir === null) {
    throw new IntegrityError(`agent ${agentId} has a v2 record but no workspace directory`);
  }
  const workspacePath = join(agentDir, 'workspace.json');
  if (lstatOrNull(workspacePath) === null) {
    throw new IntegrityError(`agent ${agentId} has a v2 record but no workspace.json`);
  }
  const workspace = (() => {
    try {
      return parseWorkspace(readFileVerified(workspacePath, `workspace.json for ${agentId}`), agentId);
    } catch (error) {
      throw new IntegrityError(
        `workspace.json for ${agentId} is invalid: ` +
          `${error instanceof Error ? error.message : String(error)}`,
      );
    }
  })();
  const registryPath = join(rootReal, 'workspace-registry.json');
  if (lstatOrNull(registryPath) === null) {
    throw new IntegrityError(`agent ${agentId} has a v2 record but no workspace-registry.json`);
  }
  const registry = (() => {
    try {
      return parseWorkspaceRegistry(readFileVerified(registryPath, 'workspace-registry.json'));
    } catch (error) {
      throw new IntegrityError(
        `workspace-registry.json is invalid: ${error instanceof Error ? error.message : String(error)}`,
      );
    }
  })();
  const entry = registry.agents.get(agentId);
  if (entry === undefined) {
    throw new IntegrityError(`agent ${agentId} has a v2 record but is not registered`);
  }
  if (entry.workspaceSha256 !== sha256(readFileVerified(workspacePath, 'workspace.json'))) {
    throw new IntegrityError(`workspace.json for ${agentId} does not match workspace-registry.json`);
  }
  cache.value = workspace;
  return workspace;
}

function snapshotAgent(rootReal: string, agentId: string): SnapshotRecord[] {
  const agentPath = ensureSafeSubdir(rootReal, ['agents', agentId], false);
  if (agentPath === null) {
    throw new ValidationError(`agent ${agentId} does not exist under this memory root`);
  }
  assertNoPendingDeletions(rootReal, agentId, agentPath);

  const memoriesDir = ensureSafeSubdir(rootReal, ['agents', agentId, 'memories'], false);
  if (memoriesDir === null) return []; // legitimate zero-memory agent

  const files = listMemoryFiles(memoriesDir, agentId);
  const workspaceCache: WorkspaceCache = { value: null };
  const records: SnapshotRecord[] = [];

  for (const filePath of files) {
    const bytes = readFileVerified(filePath, `card ${basename(filePath)}`);
    let text: string;
    try {
      text = new TextDecoder('utf-8', { fatal: true }).decode(bytes);
    } catch {
      throw new IntegrityError(`memory card is not valid UTF-8: ${filePath}`);
    }
    const parsed = (() => {
      try {
        return parseStoredCard(text, filePath);
      } catch (error) {
        throw new IntegrityError(
          `memory card is not readable for export: ${filePath}: ` +
            `${error instanceof Error ? error.message : String(error)}`,
        );
      }
    })();
    const meta = parsed.meta;
    const fileId = basename(filePath, '.md');
    if (meta.id !== fileId) {
      throw new IntegrityError(`memory card id ${meta.id} does not match its file name ${fileId}`);
    }
    if (meta.agentId !== agentId) {
      throw new IntegrityError(`memory card ${meta.id} belongs to ${meta.agentId}, not ${agentId}`);
    }
    let format: SnapshotRecord['format'];
    if (meta.schemaVersion === 0) format = 'legacy';
    else if (meta.schemaVersion === 1) format = 'v1';
    else {
      format = 'v2';
      const workspace = loadWorkspaceForV2(rootReal, agentId, workspaceCache);
      if (!workspace.personas.some((persona) => persona.personaId === meta.personaId)) {
        throw new IntegrityError(
          `memory card ${meta.id} references unknown persona ${meta.personaId}`,
        );
      }
    }
    const identity = fileIdentity(filePath);
    if (identity === null) throw new IntegrityError(`memory file vanished: ${filePath}`);
    records.push({
      id: meta.id,
      format,
      meta,
      body: parsed.body,
      digest: sha256(bytes),
      dev: identity.dev,
      ino: identity.ino,
    });
  }
  return records;
}

function sameSnapshot(left: readonly SnapshotRecord[], right: readonly SnapshotRecord[]): string | null {
  if (left.length !== right.length) {
    return `record count changed between scans (${left.length} -> ${right.length})`;
  }
  const byId = new Map(right.map((record) => [record.id, record]));
  for (const record of left) {
    const other = byId.get(record.id);
    if (!other) return `record ${record.id} disappeared between scans`;
    if (record.digest !== other.digest) return `record ${record.id} changed between scans`;
    if (record.format !== other.format) return `record ${record.id} changed format between scans`;
    if (record.dev !== other.dev || record.ino !== other.ino) {
      return `record ${record.id} was replaced between scans`;
    }
  }
  return null;
}

export function createAgentExport(options: CreateExportOptions): ExportManifest {
  const root = resolveMemoryRoot(options.root);
  const rootStat = lstatOrNull(root);
  if (rootStat === null) throw new ValidationError(`memory root does not exist: ${root}`);
  if (!rootStat.isDirectory()) throw new ValidationError(`memory root is not a directory: ${root}`);
  const rootReal = realPath(root);
  const agentId = assertAgentId(options.agentId);

  const formatVersion = options.formatVersion ?? 3;
  if (formatVersion !== 2 && formatVersion !== 3) {
    throw new ValidationError('export formatVersion must be 2 or 3');
  }
  const fsOps = options.fsOps ?? nodeFsOps;

  assertUnlocked(root);
  const first = snapshotAgent(rootReal, agentId);
  const firstLedger = readTombstoneSource(rootReal, fsOps);
  const sourceTombstones = firstLedger.ledger.lines.filter(
    (line) => line.record.agent_id === agentId,
  );
  if (formatVersion === 2 && sourceTombstones.length > 0) {
    throw new IntegrityError(
      'export v2 cannot represent this agent\'s non-empty tombstone history; refusing to discard deletion history',
    );
  }

  // Second full scan after the JSONL snapshot is built. Any observable change
  // (card added/removed/replaced, journal appearing, any root ledger append)
  // aborts the export.
  const second = snapshotAgent(rootReal, agentId);
  const secondLedger = readTombstoneSource(rootReal, fsOps);
  const difference = sameSnapshot(first, second);
  if (difference !== null) {
    throw new IntegrityError(
      `source changed during export: ${difference}; no archive was written`,
    );
  }
  if (
    firstLedger.present !== secondLedger.present ||
    firstLedger.bytes.length !== secondLedger.bytes.length ||
    firstLedger.ledger.sha256 !== secondLedger.ledger.sha256 ||
    !firstLedger.bytes.equals(secondLedger.bytes)
  ) {
    throw new IntegrityError(
      'the root tombstone ledger changed during export; no archive was written',
    );
  }
  assertUnlocked(root);

  const lines = first.map((record) =>
    JSON.stringify({
      record_format: record.format,
      id: record.id,
      agent_id: agentId,
      meta: record.meta,
      body: record.body,
      source_record_sha256: record.digest,
    }),
  );
  const memoriesJsonl = lines.length === 0 ? '' : `${lines.join('\n')}\n`;
  const tombstonesJsonl =
    formatVersion === 3
      ? Buffer.concat(sourceTombstones.map((line) => line.raw))
      : Buffer.alloc(0);

  const statusCounts: Record<string, number> = { active: 0, superseded: 0, archived: 0 };
  let legacy = 0;
  let v1 = 0;
  let v2 = 0;
  for (const record of first) {
    const status = cardStatus(record.meta);
    statusCounts[status] = (statusCounts[status] ?? 0) + 1;
    if (record.format === 'v2') v2 += 1;
    else if (record.format === 'v1') v1 += 1;
    else legacy += 1;
  }

  const payload = [
    { path: 'memories.jsonl', data: Buffer.from(memoriesJsonl, 'utf8') },
    { path: 'tombstones.jsonl', data: tombstonesJsonl },
  ];
  const durability = fsOps.durability().dirSync === 'supported' ? 'dir_sync' : 'file_fsync_only';
  const ledgerMeta: DeletionLedgerV3 = {
    status: 'included',
    complete: true,
    tombstone_count: formatVersion === 3 ? sourceTombstones.length : 0,
    path: 'tombstones.jsonl',
    bytes: tombstonesJsonl.length,
    sha256: sha256(tombstonesJsonl),
    ledger_durability: durability,
  };

  const manifest: ExportManifest = {
    format: 'agentmemory-export',
    format_version: formatVersion,
    created_at: new Date().toISOString(),
    source_agent_id: agentId,
    snapshot_mode: 'optimistic_double_scan',
    memory_count: first.length,
    legacy_count: legacy,
    v1_count: v1,
    v2_count: v2,
    status_counts: statusCounts,
    files: payload.map((entry) => ({
      path: entry.path,
      bytes: entry.data.length,
      sha256: sha256(entry.data),
    })),
    deletion_ledger:
      formatVersion === 3
        ? ledgerMeta
        : { status: 'unavailable_in_1a', complete: false, tombstone_count: 0 },
    attachments: 'not_supported_in_1a',
    relationships: 'not_supported_in_1a',
    policy: 'not_exported',
  };

  const buffer = createZip([
    { name: 'manifest.json', data: Buffer.from(`${JSON.stringify(manifest, null, 2)}\n`, 'utf8') },
    ...payload.map((entry) => ({ name: entry.path, data: entry.data })),
  ]);

  const report = (options.verify ?? verifyArchive)(buffer, 'agentmemory-export');
  if (!report.valid) {
    throw new IntegrityError(
      'the generated export failed its own verification and was not written',
      report.errors,
    );
  }

  // Final lock check: a writer that started after the second scan means this
  // snapshot may already be stale.
  assertUnlocked(root);

  const target = resolve(options.outputPath);
  const rel = relative(rootReal, target);
  if (!rel.startsWith('..')) {
    throw new ValidationError('export output must be written outside the memory root');
  }
  if (lstatOrNull(dirname(target)) === null) {
    throw new ValidationError(`export output directory does not exist: ${dirname(target)}`);
  }
  publishArchive(target, buffer);
  return manifest;
}

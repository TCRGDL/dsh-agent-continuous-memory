/**
 * Root-wide consistent backup (stage 1a-6.2).
 *
 * The caller must already hold the root `AgentLock`; this module verifies that
 * instead of taking a lock itself (same rule as `MemoryService`). While it runs,
 * cooperative CLI writers are blocked by that lock — but the archive still
 * re-checks every source file's SHA-256 right before publishing, because a
 * same-privilege process is outside the lock's threat model.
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
  fileIdentity,
  lstatOrNull,
  readFileVerified,
  removeIfSameFile,
  renameWithRetry,
  writeExclusive,
  type FileIdentity,
} from '../core/fs-safe.ts';
import { sha256 } from '../core/hash.ts';
import type { AgentLock } from '../core/lock.ts';
import {
  agentCurrentPath,
  agentDir,
  agentIdentityPath,
  agentMemoriesDir,
  agentsRoot,
  policyPath,
  resolveMemoryRoot,
} from '../core/paths.ts';
import { readDeletionJournal } from '../storage/deletion.ts';
import { LocalMemoryStore } from '../storage/local-store.ts';
import { scanMemories } from '../storage/scan.ts';
import { createZip } from '../review/zip.ts';
import { verifyArchive } from './verify.ts';
import type { BackupManifest } from './verify.ts';

export interface CreateBackupOptions {
  root?: string;
  outputPath: string;
  /** A live, unreleased lock for the same root. The caller owns its lifetime. */
  lock: AgentLock;
}

interface SourceFile {
  name: string;
  data: Buffer;
  /** Absolute path re-checked before publishing. */
  sourcePath: string;
  sha256: string;
}

const ALLOWED_ROOT_ENTRIES = new Set(['agents', 'policy', 'backups', 'review_outbox', '.lock']);
const ALLOWED_AGENT_ENTRIES = new Set([
  'memories',
  'quarantine',
  'deletion-journal.json',
  'index.json',
  'identity.md',
  'current.md',
]);

function assertDirectory(path: string, label: string): void {
  const stat = lstatOrNull(path);
  if (stat === null) throw new ValidationError(`${label} does not exist: ${path}`);
  if (stat.isSymbolicLink()) throw new IntegrityError(`${label} is a symlink: ${path}`);
  if (!stat.isDirectory()) throw new ValidationError(`${label} is not a directory: ${path}`);
}

function readIfPresent(path: string): Buffer | null {
  const stat = lstatOrNull(path);
  if (stat === null) return null;
  return readFileVerified(path, `backup source ${basename(path)}`);
}

function listAgents(root: string): string[] {
  const dir = agentsRoot(root);
  const stat = lstatOrNull(dir);
  if (stat === null) return [];
  assertDirectory(dir, 'agents directory');

  const agents: string[] = [];
  for (const entry of readdirSync(dir, { withFileTypes: true }).sort((a, b) =>
    a.name.localeCompare(b.name),
  )) {
    const path = join(dir, entry.name);
    const entryStat = lstatOrNull(path);
    if (entryStat === null) throw new IntegrityError(`agent entry vanished: ${path}`);
    if (entryStat.isSymbolicLink()) throw new IntegrityError(`agent entry is a symlink: ${path}`);
    if (!entryStat.isDirectory()) {
      throw new ValidationError(`unexpected file in agents directory: ${path}`);
    }
    agents.push(assertAgentId(entry.name));
  }
  return agents;
}

function checkAgentEntries(root: string, agentId: string): void {
  const dir = agentDir(root, agentId);
  for (const entry of readdirSync(dir)) {
    if (!ALLOWED_AGENT_ENTRIES.has(entry)) {
      throw new ValidationError(`unknown authoritative file in agent ${agentId}: ${entry}`);
    }
  }
}

function assertNoPendingDeletions(root: string, agentId: string): void {
  const store = new LocalMemoryStore(root, agentId);
  const records = readDeletionJournal(store);
  if (records.length > 0) {
    throw new IntegrityError(
      `agent ${agentId} has ${records.length} unresolved deletion record(s); refusing to back up ` +
        'a store with a half-finished transaction',
      records.map((record) => `${record.memoryId} (${record.phase})`),
    );
  }
  const quarantine = store.quarantineDirPath(false);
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

function collectAgent(root: string, agentId: string, sources: SourceFile[]): BackupManifest['agents'][number] {
  checkAgentEntries(root, agentId);
  assertNoPendingDeletions(root, agentId);

  let legacy = 0;
  let v1 = 0;
  const memoriesDir = agentMemoriesDir(root, agentId);
  if (lstatOrNull(memoriesDir) !== null) {
    const scan = scanMemories(memoriesDir, agentId);
    if (scan.issues.length > 0) {
      throw new IntegrityError(
        `agent ${agentId} has ${scan.issues.length} unreadable or untrusted card(s); ` +
          'refusing to create a backup that silently omits them',
        scan.issues.map((issue) => `${issue.file}: ${issue.reason} (${issue.severity})`),
      );
    }
    for (const record of scan.records) {
      const bytes = readFileVerified(record.filePath, `card ${record.meta.id}`);
      assertMemoryId(record.meta.id);
      sources.push({
        name: `snapshot/agents/${agentId}/memories/${record.meta.id}.md`,
        data: bytes,
        sourcePath: record.filePath,
        sha256: sha256(bytes),
      });
      if (record.meta.schemaVersion === 1) v1 += 1;
      else legacy += 1;
    }
  }

  for (const [name, path] of [
    ['identity.md', agentIdentityPath(root, agentId)],
    ['current.md', agentCurrentPath(root, agentId)],
  ] as const) {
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

  return { agent_id: agentId, memory_count: legacy + v1, legacy_count: legacy, v1_count: v1 };
}

function recheckSources(sources: readonly SourceFile[]): void {
  for (const source of sources) {
    const current = readFileVerified(source.sourcePath, `backup source ${source.name}`);
    if (sha256(current) !== source.sha256) {
      throw new IntegrityError(
        `source changed during backup: ${source.sourcePath}; refusing to publish a mixed snapshot`,
      );
    }
  }
}

function publish(outputPath: string, buffer: Buffer): void {
  const target = resolve(outputPath);
  const parent = dirname(target);
  const parentStat = lstatOrNull(parent);
  if (parentStat === null || !parentStat.isDirectory()) {
    throw new ValidationError(`backup output directory does not exist: ${parent}`);
  }
  if (lstatOrNull(target) !== null) {
    throw new ValidationError(`backup output already exists, refusing to overwrite: ${target}`);
  }

  const temp = join(parent, `.${basename(target)}.${process.pid}.tmp`);
  const identity: FileIdentity | null = writeExclusive(temp, buffer);
  try {
    renameWithRetry(temp, target);
  } catch (error) {
    removeIfSameFile(temp, identity);
    throw error;
  }

  // The archive was verified in memory before publishing; re-read the published
  // bytes to catch a write that did not land as intended. Never delete a file
  // here: it already has the final name.
  const written = readFileVerified(target, 'published backup');
  if (sha256(written) !== sha256(buffer)) {
    throw new IntegrityError(
      `backup ${target} was published but its bytes do not match what was verified; ` +
        'inspect the file before deleting it',
    );
  }
}

export function createRootBackup(options: CreateBackupOptions): BackupManifest {
  const root = resolveMemoryRoot(options.root);
  options.lock.assertHeldFor(root);

  for (const entry of readdirSync(root)) {
    if (!ALLOWED_ROOT_ENTRIES.has(entry)) {
      throw new ValidationError(`unknown authoritative entry in memory root: ${entry}`);
    }
  }

  const sources: SourceFile[] = [];
  const agents = listAgents(root).map((agentId) => collectAgent(root, agentId, sources));

  const policyFile = policyPath(root);
  const policyBytes = readIfPresent(policyFile);
  if (policyBytes !== null) {
    // Validate before snapshotting: a backup must not preserve a policy the
    // current build cannot read.
    parsePolicyText(policyBytes.toString('utf8'));
    sources.push({
      name: 'snapshot/policy/policy.json',
      data: policyBytes,
      sourcePath: policyFile,
      sha256: sha256(policyBytes),
    });
  }

  // 1a has no persistent tombstones: an empty placeholder, never a ledger.
  sources.push({
    name: 'snapshot/tombstones.jsonl',
    data: Buffer.alloc(0),
    sourcePath: '',
    sha256: sha256(Buffer.alloc(0)),
  });

  recheckSources(sources.filter((source) => source.sourcePath !== ''));

  const payload = sources
    .map((source) => ({
      name: source.name,
      data: source.data,
      bytes: source.data.length,
      sha256: source.sha256,
    }))
    .sort((left, right) => left.name.localeCompare(right.name));

  const manifest: BackupManifest = {
    format: 'agentmemory-backup',
    format_version: 1,
    created_at: new Date().toISOString(),
    snapshot_scope: 'memory_root',
    snapshot_mode: 'exclusive_root_lock',
    agents,
    files: payload.map((entry) => ({ path: entry.name, bytes: entry.bytes, sha256: entry.sha256 })),
    indexes: 'omitted_rebuild_on_restore',
    runtime_lock: 'omitted',
    policy: { included: policyBytes !== null, restore_requires_explicit_opt_in: true },
    deletion_ledger: { status: 'unavailable_in_1a', complete: false, tombstone_count: 0 },
    attachments: 'not_supported_in_1a',
  };

  const buffer = createZip([
    { name: 'manifest.json', data: Buffer.from(`${JSON.stringify(manifest, null, 2)}\n`, 'utf8') },
    ...payload.map((entry) => ({ name: entry.name, data: entry.data })),
  ]);

  const report = verifyArchive(buffer, 'agentmemory-backup');
  if (!report.valid) {
    throw new IntegrityError(
      'the generated backup failed its own verification and was not written',
      report.errors,
    );
  }

  const target = resolve(options.outputPath);
  const rel = relative(root, target);
  if (!rel.startsWith('..') && (rel === 'agents' || rel.startsWith(`agents${sep}`) ||
      rel === 'policy' || rel.startsWith(`policy${sep}`))) {
    throw new ValidationError('backup output must not be written inside agents/ or policy/');
  }
  mkdirSync(dirname(target), { recursive: true });
  publish(target, buffer);
  return manifest;
}

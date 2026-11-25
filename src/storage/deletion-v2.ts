/**
 * Stage 1b-3 normal forward deletion transaction.
 *
 * This is deliberately not a recovery engine. If a step fails, the journal,
 * marker, quarantine and tombstone evidence stay on disk; subsequent normal
 * operations must fail closed until Stage 1b-4 implements W1–W6.
 */

import { dirname, isAbsolute, join, relative, resolve } from 'node:path';
import {
  DurabilityLimitedError,
  IntegrityError,
  RecoveryIncompleteError,
  SecurityError,
} from '../core/errors.ts';
import { readFileVerified, fileIdentity, lstatOrNull, removeIfSameFile, renameWithRetry, syncDirectory } from '../core/fs-safe.ts';
import { sha256 } from '../core/hash.ts';
import { personaIdOf } from '../core/meta.ts';
import type { MemoryRecord } from '../core/memory-types.ts';
import type { LocalMemoryStore } from './local-store.ts';
import {
  DELETION_JOURNAL_MAX_BYTES,
  emptyJournalV2,
  readJournalFileAny,
  writeJournalV2,
} from './deletion-journal-v2.ts';
import type { DeletionPhase, JournalV2, JournalV2Record } from './deletion-journal-v2.ts';
import {
  ACTIVE_MARKER_MAX_BYTES,
  readDeletionMarker,
  writeDeletionMarker,
} from './deletion-marker.ts';
import type { DeletionMarker } from './deletion-marker.ts';
import { readTombstoneSource } from './tombstone-ledger.ts';
import { parseWorkspace, parseWorkspaceRegistry } from '../backup/workspace.ts';
import { assertAgentId } from '../core/access-policy.ts';
import { highWaterFromLedger, buildIndexV2, readIndexState, writeIndexV2 } from '../indexing/index-v2.ts';
import { rebuildIndexV2 } from '../indexing/indexer.ts';
import { appendTombstone } from './tombstone-writer.ts';
import type { TombstoneRecord } from './tombstone-ledger.ts';
import { parseStoredCard } from './frontmatter.ts';

const JOURNAL = 'deletion-journal.json';
const MARKER = 'deletion-active.json';

export function deletionJournalPath(store: LocalMemoryStore): string {
  return join(store.agentDirPath(), JOURNAL);
}
export function deletionMarkerPath(store: LocalMemoryStore): string {
  return join(store.agentDirPath(), MARKER);
}

/** Collect txids held by any pending Journal, Marker, or quarantine name. */
export function collectPendingTxids(store: LocalMemoryStore): Set<string> {
  const out = new Set<string>();
  const rootReal = store.fsOps.realpath(store.root);
  const agentsDir = join(rootReal, 'agents');
  const registryPath = join(rootReal, 'workspace-registry.json');
  const registryStat = lstatOrNull(registryPath, store.fsOps);
  let registry: ReturnType<typeof parseWorkspaceRegistry> | null = null;
  if (registryStat !== null) {
    if (registryStat.isSymbolicLink() || !registryStat.isFile()) {
      throw new SecurityError('workspace-registry.json is not a trusted file');
    }
    registry = parseWorkspaceRegistry(
      readFileVerified(registryPath, 'workspace registry', store.fsOps),
    );
  } else if (lstatOrNull(join(rootReal, 'workspace.json'), store.fsOps) !== null) {
    throw new IntegrityError(
      'workspace-registry.json is absent but a Workspace file exists (registry_absent_with_workspace)',
    );
  }

  const agentsStat = lstatOrNull(agentsDir, store.fsOps);
  if (agentsStat === null) {
    if (registry !== null && registry.agents.size > 0) {
      throw new IntegrityError(
        'workspace-registry.json declares initialized Agents, but agents/ is missing',
      );
    }
    return out;
  }
  if (agentsStat.isSymbolicLink() || !agentsStat.isDirectory()) {
    throw new SecurityError('agents directory is not a trusted directory');
  }
  const agentsReal = store.fsOps.realpath(agentsDir);
  if (agentsReal !== resolve(agentsDir)) {
    throw new SecurityError('agents directory resolves outside the memory root');
  }

  const names = store.fsOps.readdir(agentsDir);

  for (const agent of names) {
    try {
      assertAgentId(agent);
    } catch {
      throw new SecurityError(`unsafe Agent directory name: ${agent}`);
    }
    const dir = join(agentsDir, agent);
    const stat = lstatOrNull(dir, store.fsOps);
    if (stat === null || stat.isSymbolicLink() || !stat.isDirectory()) {
      throw new SecurityError(`Agent directory is not trusted: ${agent}`);
    }
    const dirReal = store.fsOps.realpath(dir);
    const rel = relative(agentsReal, dirReal);
    if (rel.startsWith('..') || isAbsolute(rel)) {
      throw new SecurityError(`Agent directory escapes the memory root: ${agent}`);
    }

    const workspacePath = join(dir, 'workspace.json');
    const workspaceStat = lstatOrNull(workspacePath, store.fsOps);
    if (registry === null) {
      if (workspaceStat !== null) {
        throw new IntegrityError(
          `workspace-registry.json is absent but ${agent} has workspace.json (registry_absent_with_workspace)`,
        );
      }
    } else {
      const entry = registry.agents.get(agent);
      if (workspaceStat === null) {
        if (entry !== undefined) {
          throw new IntegrityError(
            `agent ${agent} is registered but its workspace.json is missing`,
          );
        }
      } else {
        if (entry === undefined) {
          throw new IntegrityError(
            `agent ${agent} has workspace.json but is not registered`,
          );
        }
        const workspaceBytes = readFileVerified(workspacePath, 'workspace.json', store.fsOps);
        const parsed = parseWorkspace(workspaceBytes, agent);
        if (sha256(workspaceBytes) !== entry.workspaceSha256) {
          throw new IntegrityError(
            `agent ${agent} workspace.json does not match workspace-registry.json`,
          );
        }
        void parsed;
      }
    }

    const journal = readJournalFileAny(join(dir, JOURNAL), agent, store.fsOps);
    if (journal !== null) {
      const records = journal.kind === 'v2' ? journal.value.records : journal.records;
      for (const record of records) {
        const txid = (record as { txid?: unknown }).txid;
        if (typeof txid === 'string') out.add(txid);
      }
    }
    const marker = readDeletionMarker(join(dir, MARKER), agent, store.fsOps);
    if (marker !== null) out.add(marker.txid);
    const quarantine = join(dir, 'quarantine');
    const qStat = lstatOrNull(quarantine, store.fsOps);
    if (qStat === null) continue;
    if (qStat.isSymbolicLink() || !qStat.isDirectory()) {
      throw new SecurityError(`quarantine is not a trusted directory: ${agent}`);
    }
    const qReal = store.fsOps.realpath(quarantine);
    const qRel = relative(dirReal, qReal);
    if (qRel.startsWith('..') || isAbsolute(qRel)) {
      throw new SecurityError(`quarantine escapes the Agent directory: ${agent}`);
    }
    for (const name of store.fsOps.readdir(quarantine)) {
      const match = /^mem-\d{8}-\d{6}-[a-z0-9]{4,6}\.(del-[a-z0-9]+-[0-9a-f]{8})\.md$/.exec(name);
      if (match === null) {
        throw new IntegrityError(`unexplained quarantine entry: ${agent}/quarantine/${name}`);
      }
      out.add(match[1]!);
    }
  }
  if (registry !== null) {
    for (const registered of registry.agents.keys()) {
      if (!names.includes(registered)) {
        throw new IntegrityError(
          `workspace-registry.json registers ${registered}, but its Agent directory is missing`,
        );
      }
    }
  }
  return out;
}

function assertDurability(store: LocalMemoryStore): void {
  if (store.fsOps.durability().dirSync !== 'supported') {
    throw new DurabilityLimitedError(
      'deletion requires directory-sync durability; original card and evidence were left untouched',
    );
  }
}

function markerFor(record: JournalV2Record, now: Date): DeletionMarker {
  return {
    format: 'agentmemory-deletion-active',
    format_version: 1,
    agent_id: record.agent_id,
    txid: record.txid,
    phase: record.phase,
    nonce: record.marker_nonce,
    updated_at: now.toISOString(),
  };
}

function journalWith(record: JournalV2Record): JournalV2 {
  return {
    format: 'agentmemory-deletion-journal',
    format_version: 2,
    agent_id: record.agent_id,
    records: [record],
  };
}

function persist(
  store: LocalMemoryStore,
  journalPath: string,
  markerPath: string,
  record: JournalV2Record,
  now: Date,
): void {
  const journal = journalWith(record);
  writeJournalV2(store, journal, journalPath);
  const readJournal = readJournalFileAny(journalPath, record.agent_id, store.fsOps);
  if (readJournal === null || readJournal.kind !== 'v2') {
    throw new IntegrityError('journal v2 disappeared after write');
  }
  store.fsOps.checkpoint(`deletion:journal-${record.phase.replace('_', '-')}`);
  writeDeletionMarker(store, markerPath, markerFor(record, now));
  store.fsOps.checkpoint(`deletion:marker-${record.phase.replace('_', '-')}`);
}

function sourcePersona(meta: MemoryRecord['meta']): string | null {
  const persona = personaIdOf(meta);
  return persona === undefined ? null : persona;
}

/**
 * Execute one normal forward delete. The caller must already hold the root
 * AgentLock and must have checked store health.
 */
export function deleteMemoryV2(store: LocalMemoryStore, memoryId: string): void {

  const journalPath = deletionJournalPath(store);
  const markerPath = deletionMarkerPath(store);
  const journal = readJournalFileAny(journalPath, store.agentId, store.fsOps);
  if (journal !== null && journal.kind === 'v2' && journal.value.records.length > 0) {
    throw new RecoveryIncompleteError(
      'a v2 deletion transaction is pending; automatic recovery is not implemented in 1b-3',
      journal.value.records.map((record) => `${record.memory_id}: ${record.phase}`),
    );
  }
  if (journal !== null && journal.kind === 'v1' && journal.records.length > 0) {
    throw new RecoveryIncompleteError(
      'a legacy v1 deletion journal is pending; migration is required before a new delete',
    );
  }
  if (lstatOrNull(markerPath, store.fsOps) !== null) {
    throw new RecoveryIncompleteError('an active deletion marker exists; refusing a second transaction');
  }
  const quarantineDir = store.quarantineDirPath(false);
  if (quarantineDir !== null && store.fsOps.readdir(quarantineDir).length > 0) {
    throw new RecoveryIncompleteError('quarantine is not empty; refusing a new transaction');
  }

  const source = readTombstoneSource(store.root, store.fsOps);
  if (
    source.ledger.records.some(
      (record) => record.agent_id === store.agentId && record.memory_id === memoryId,
    )
  ) {
    throw new IntegrityError(`memory ${memoryId} already has a Tombstone`);
  }

  const high = highWaterFromLedger(source.ledger, store.agentId);
  // Read-only global preflight must complete before any Index v1/missing upgrade.
  const pendingTxids = collectPendingTxids(store);
  const indexState = readIndexState(store);
  if (
    indexState.kind === 'v2' &&
    (indexState.value.deletion_commit_seq !== high.seq ||
      indexState.value.last_committed_transaction_id !== high.lastTxid)
  ) {
    throw new IntegrityError(
      'index v2 high-water conflicts with the Tombstone ledger; refusing to start a deletion',
    );
  }
  if (indexState.kind !== 'v2') {
    // W2 requires a durable pre-commit Index v2 high-water before J/M/rename.
    const upgraded = rebuildIndexV2(store);
    if (
      upgraded.deletion_commit_seq !== high.seq ||
      upgraded.last_committed_transaction_id !== high.lastTxid
    ) {
      throw new IntegrityError('index v2 upgrade did not preserve the ledger high-water');
    }
  }

  const record = store.read(memoryId);
  if (record.meta.agentId !== store.agentId || record.meta.id !== memoryId) {
    throw new IntegrityError('source card identity does not match the requested memory');
  }
  const originalPath = store.memoryFilePathFor(memoryId);
  const bytes = readFileVerified(originalPath, `card ${memoryId}`, store.fsOps);
  const parsed = parseStoredCard(bytes.toString('utf8'), originalPath);
  if (parsed.meta.id !== memoryId || parsed.meta.agentId !== store.agentId) {
    throw new IntegrityError('source card metadata does not match the requested memory');
  }
  const identity = fileIdentity(originalPath, store.fsOps);
  if (identity === null) throw new IntegrityError('source card disappeared before deletion');

  const now = store.fsOps.clock();
  const txid = store.fsOps.newTxid(now);
  const nonce = store.fsOps.nonce();
  if (source.ledger.lines.some((line) => line.record.txid === txid) || pendingTxids.has(txid)) {
    throw new IntegrityError('generated txid collides with an existing or pending transaction');
  }
  const quarantineName = `${memoryId}.${txid}.md`;

  const sequence = high.seq + 1;
  const base: JournalV2Record = {
    txid,
    marker_nonce: nonce,
    agent_id: store.agentId,
    memory_id: memoryId,
    original_name: `${memoryId}.md`,
    quarantine_name: quarantineName,
    dev: identity.dev.toString(10),
    ino: identity.ino.toString(10),
    source_bytes: bytes.length,
    source_sha256: sha256(bytes),
    source_persona_id: sourcePersona(parsed.meta),
    phase: 'prepared',
    deletion_commit_seq: null,
    prepared_at: now.toISOString(),
    quarantined_at: null,
    index_committed_at: null,
    tombstone_at: null,
    tombstone_sha256: null,
    durability: store.fsOps.durability().dirSync === 'supported' ? 'dir_sync' : 'file_fsync_only',
  };

  const memoryDir = store.memoriesDirPath();
  const quarantine = store.quarantineDirPath(true);
  if (quarantine === null) throw new SecurityError('could not create quarantine directory');

  writeJournalV2(store, journalWith(base), journalPath);
  store.fsOps.checkpoint('deletion:journal-prepared');
  writeDeletionMarker(store, markerPath, markerFor(base, now));
  store.fsOps.checkpoint('deletion:marker-prepared');

  const quarantinePath = join(quarantine, quarantineName);
  renameWithRetry(originalPath, quarantinePath, 6, store.fsOps);
  syncDirectory(store.fsOps, memoryDir);
  syncDirectory(store.fsOps, quarantine);
  const moved = fileIdentity(quarantinePath, store.fsOps);
  const movedBytes = readFileVerified(quarantinePath, 'quarantined card', store.fsOps);
  if (
    moved === null ||
    moved.dev !== identity.dev ||
    moved.ino !== identity.ino ||
    !movedBytes.equals(bytes)
  ) {
    throw new IntegrityError('quarantined file identity or bytes changed');
  }
  store.fsOps.checkpoint('deletion:quarantine-renamed');

  const quarantined: JournalV2Record = {
    ...base,
    phase: 'quarantined',
    quarantined_at: store.fsOps.clock().toISOString(),
  };
  persist(store, journalPath, markerPath, quarantined, store.fsOps.clock());

  const scan = store.scan();
  const integrity = scan.issues.filter((issue) => issue.severity === 'integrity');
  if (integrity.length > 0) {
    throw new IntegrityError('scan found integrity issues before index commit', integrity.map((i) => i.file));
  }
  const committedIndex = buildIndexV2(store, scan.records, { seq: sequence, lastTxid: txid });
  writeIndexV2(store, committedIndex);
  store.fsOps.checkpoint('deletion:index-written');

  const committed: JournalV2Record = {
    ...quarantined,
    phase: 'index_committed',
    deletion_commit_seq: sequence,
    index_committed_at: store.fsOps.clock().toISOString(),
  };
  persist(store, journalPath, markerPath, committed, store.fsOps.clock());

  const tombstoneAt = store.fsOps.clock().toISOString();
  const timeFixed: JournalV2Record = { ...committed, tombstone_at: tombstoneAt };
  writeJournalV2(store, journalWith(timeFixed), journalPath);
  store.fsOps.checkpoint('deletion:tombstone-time-fixed');

  const tombstone: TombstoneRecord = {
    format: 'agentmemory-tombstone',
    format_version: 1,
    agent_id: store.agentId,
    memory_id: memoryId,
    txid,
    deletion_commit_seq: sequence,
    deleted_at: tombstoneAt,
    source_sha256: base.source_sha256,
    source_bytes: base.source_bytes,
    source_persona_id: base.source_persona_id,
  };
  const appended = appendTombstone(store, store.root, tombstone);

  if (appended.durability === 'file_fsync_only') {
    const limited: JournalV2Record = {
      ...timeFixed,
      tombstone_sha256: appended.lineSha256,
      durability: 'file_fsync_only',
    };
    writeJournalV2(store, journalWith(limited), journalPath);
    throw new DurabilityLimitedError(
      `tombstone for ${memoryId} (${txid}) is file-fsync-only; quarantine and journal were preserved`,
    );
  }
  store.fsOps.checkpoint('deletion:tombstone-durable');

  const cleanup: JournalV2Record = {
    ...timeFixed,
    phase: 'cleanup_pending',
    tombstone_sha256: appended.lineSha256,
    durability: 'dir_sync',
  };
  persist(store, journalPath, markerPath, cleanup, store.fsOps.clock());

  const qIdentity = fileIdentity(quarantinePath, store.fsOps);
  if (
    qIdentity === null ||
    qIdentity.dev !== identity.dev ||
    qIdentity.ino !== identity.ino ||
    !removeIfSameFile(quarantinePath, { dev: identity.dev, ino: identity.ino }, store.fsOps)
  ) {
    throw new IntegrityError('quarantined file changed before purge');
  }
  syncDirectory(store.fsOps, quarantine);
  if (lstatOrNull(originalPath, store.fsOps) !== null || lstatOrNull(quarantinePath, store.fsOps) !== null) {
    throw new IntegrityError('original or quarantined file still exists after purge');
  }
  store.fsOps.checkpoint('deletion:quarantine-purged');

  store.fsOps.unlink(markerPath);
  syncDirectory(store.fsOps, dirname(markerPath));
  store.fsOps.checkpoint('deletion:marker-removed');
  store.fsOps.unlink(journalPath);
  syncDirectory(store.fsOps, dirname(journalPath));
  store.fsOps.checkpoint('deletion:journal-removed');





}

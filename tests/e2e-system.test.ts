import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, describe, test } from 'node:test';
import { AgentLock } from '../src/core/lock.ts';
import { MemoryService, LEGACY_MAINTENANCE } from '../src/core/memory-service.ts';
import { createTrustedSession } from '../src/core/trusted-session.ts';
import { initAgentWorkspace } from '../src/workspace/initialize.ts';
import { sha256 } from '../src/core/hash.ts';
import { createRootBackup } from '../src/backup/create.ts';
import { createAgentExport } from '../src/backup/export.ts';
import { verifyArchive } from '../src/backup/verify.ts';
import { readStoredZip } from '../src/backup/archive.ts';
import { projectMemory } from '../src/core/memory-view.ts';
import { parseStoredCard } from '../src/storage/frontmatter.ts';

const dirs: string[] = [];
const CREATED = '2026-11-15T00:00:00.000Z';

function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'acm-e2e-'));
  dirs.push(dir);
  return dir;
}

after(() => {
  for (const dir of dirs) rmSync(dir, { recursive: true, force: true });
});

function init(root: string, agentId = 'agent_a'): void {
  const lock = AgentLock.acquire(root);
  try {
    initAgentWorkspace({ root, agentId, lock });
  } finally {
    lock.release();
  }
}

function addPersonas(
  root: string,
  agentId: string,
  extra: Array<{ persona_id: string; status: 'active' | 'disabled' }>,
): void {
  const lock = AgentLock.acquire(root);
  try {
    const wsPath = join(root, 'agents', agentId, 'workspace.json');
    const ws = JSON.parse(readFileSync(wsPath, 'utf8')) as {
      personas: Array<Record<string, unknown>>;
    };
    for (const persona of extra) {
      ws.personas.push({
        persona_id: persona.persona_id,
        display_name: persona.persona_id,
        status: persona.status,
        created_at: CREATED,
      });
    }
    const bytes = Buffer.from(JSON.stringify(ws, null, 2) + '\n', 'utf8');
    writeFileSync(wsPath, bytes);
    const registryPath = join(root, 'workspace-registry.json');
    const registry = JSON.parse(readFileSync(registryPath, 'utf8')) as {
      agents: Record<string, { workspace_sha256: string }>;
    };
    registry.agents[agentId]!.workspace_sha256 = sha256(bytes);
    writeFileSync(registryPath, JSON.stringify(registry, null, 2) + '\n', 'utf8');
  } finally {
    lock.release();
  }
}

function cardV1(id: string, agentId = 'agent_a'): string {
  return [
    '---',
    'schema_version: "1"',
    `id: "${id}"`,
    `agent_id: "${agentId}"`,
    'kind: "event"',
    'origin: "experienced"',
    'content_class: "distilled"',
    'classified_by: "host"',
    'certainty: "confirmed"',
    'source_refs: ["seed"]',
    'status: "active"',
    'supersedes: []',
    'sensitivity: "normal"',
    'title: "v1 card"',
    'event_time: null',
    `recorded_at: "${CREATED}"`,
    'tags: []',
    '---',
    '',
    'v1 body',
    '',
  ].join('\n');
}

function cardLegacy(id: string, agentId = 'agent_a'): string {
  return [
    '---',
    `id: "${id}"`,
    `agent_id: "${agentId}"`,
    'kind: "experience"',
    'title: "legacy card"',
    'source_id: "seed"',
    'event_time: null',
    `recorded_at: "${CREATED}"`,
    'tags: []',
    'contains_raw_conversation: false',
    '---',
    '',
    'legacy body',
    '',
  ].join('\n');
}

function writeCard(root: string, id: string, text: string): string {
  const path = join(root, 'agents', 'agent_a', 'memories', `${id}.md`);
  writeFileSync(path, text, 'utf8');
  return path;
}

function boundedSession(root: string, personaId: string, sessionId: string) {
  return createTrustedSession({ root, agentId: 'agent_a', personaId, sessionId });
}

function withLock<T>(root: string, fn: (lock: AgentLock) => T): T {
  const lock = AgentLock.acquire(root);
  try {
    return fn(lock);
  } finally {
    lock.release();
  }
}

function createV2(root: string, personaId: string, title: string, sessionId = 'session') {
  return withLock(root, (lock) =>
    new MemoryService({
      root,
      agentId: 'agent_a',
      lock,
      trustedSession: boundedSession(root, personaId, sessionId),
    }).create({ contentClass: 'distilled', kind: 'event', title, body: `${title} body` }),
  );
}

describe('stage 1a-7 system end-to-end', () => {
  test('e2e1_init_v2_read_search_backup_export', () => {
    const root = tempDir();
    init(root);
    const record = createV2(root, 'main', 'new agent card', 'session-main');
    const sourceBefore = readFileSync(record.filePath);
    assert.equal(record.meta.schemaVersion, 2);

    const reader = new MemoryService({ root, agentId: 'agent_a' });
    assert.equal(reader.read(record.meta.id).meta.schemaVersion, 2);
    assert.equal(reader.list().length, 1);
    assert.equal(reader.search('new agent')[0]?.entry.personaId, 'main');
    const view = projectMemory(reader.read(record.meta.id));
    assert.equal(view.personaId, 'main');

    const backupOut = join(tempDir(), 'backup.zip');
    const backup = withLock(root, (lock) =>
      createRootBackup({ root, outputPath: backupOut, lock, formatVersion: 2 }),
    );
    assert.equal(backup.format_version, 2);
    assert.equal(backup.agents[0]?.v2_count, 1);
    assert.equal(verifyArchive(readFileSync(backupOut), 'agentmemory-backup').valid, true);

    const exportOut = join(tempDir(), 'export.zip');
    const exported = createAgentExport({ root, agentId: 'agent_a', outputPath: exportOut, formatVersion: 2 });
    assert.equal(exported.v2_count, 1);
    assert.equal(verifyArchive(readFileSync(exportOut), 'agentmemory-export').valid, true);
    const jsonl = readStoredZip(readFileSync(exportOut))
      .entries.find((entry) => entry.name === 'memories.jsonl')!
      .data.toString('utf8');
    assert.match(jsonl, /"record_format":"v2"/);
    assert.match(jsonl, /"personaId":"main"/);
    assert.doesNotMatch(jsonl, /session-main/);

    assert.ok(
      readFileSync(record.filePath).equals(sourceBefore),
      'the source v2 card must be byte-identical after read/list/search/backup/export',
    );
    assert.doesNotMatch(readFileSync(record.filePath, 'utf8'), /session-main/);
  });

  test('e2e2_legacy_v1_v2_mixed_backup_export_and_updates', () => {
    const root = tempDir();
    init(root);
    const v2 = createV2(root, 'main', 'v2 card');
    const legacyId = 'mem-20260101-000001-aaaaaa';
    const legacyPath = writeCard(root, legacyId, cardLegacy(legacyId));
    const v1Path = writeCard(root, 'mem-20260101-000002-bbbbbb', cardV1('mem-20260101-000002-bbbbbb'));

    const service = new MemoryService({ root, agentId: 'agent_a' });
    const records = service.list();
    assert.equal(records.length, 3);
    assert.deepEqual(
      records.map((record) => record.meta.schemaVersion).sort(),
      [0, 1, 2],
    );
    assert.equal(service.search('legacy body').length, 1);
    assert.equal(projectMemory(service.read(v2.meta.id)).personaId, 'main');
    assert.equal(projectMemory(service.read(legacyId)).personaId, undefined);

    const backupOut = join(tempDir(), 'backup.zip');
    const backup = withLock(root, (lock) =>
      createRootBackup({ root, outputPath: backupOut, lock, formatVersion: 2 }),
    );
    assert.equal(backup.agents[0]?.legacy_count, 1);
    assert.equal(backup.agents[0]?.v1_count, 1);
    assert.equal(backup.agents[0]?.v2_count, 1);
    assert.equal(backup.agents[0]?.memory_count, 3);

    const exportOut = join(tempDir(), 'export.zip');
    const exported = createAgentExport({ root, agentId: 'agent_a', outputPath: exportOut, formatVersion: 2 });
    assert.equal(exported.legacy_count, 1);
    assert.equal(exported.v1_count, 1);
    assert.equal(exported.v2_count, 1);
    assert.equal(verifyArchive(readFileSync(exportOut), 'agentmemory-export').valid, true);

    const archivedV1 = withLock(root, (lock) =>
      new MemoryService({
        root,
        agentId: 'agent_a',
        lock,
        trustedSession: boundedSession(root, 'main', 'session-main'),
      }).archive('mem-20260101-000002-bbbbbb'),
    );
    assert.equal(archivedV1.meta.schemaVersion, 1);
    assert.equal('personaId' in archivedV1.meta, false);
    const archivedV2 = withLock(root, (lock) =>
      new MemoryService({
        root,
        agentId: 'agent_a',
        lock,
        trustedSession: boundedSession(root, 'main', 'session-main'),
      }).archive(v2.meta.id),
    );
    assert.equal(archivedV2.meta.schemaVersion, 2);
    assert.equal(archivedV2.meta.schemaVersion === 2 && archivedV2.meta.personaId, 'main');
    assert.equal(readFileSync(legacyPath, 'utf8'), cardLegacy(legacyId));
    assert.match(readFileSync(v1Path, 'utf8'), /schema_version: "1"/);
  });

  test('e2e3_persona_sessions_keep_sources_separate', () => {
    const root = tempDir();
    init(root);
    addPersonas(root, 'agent_a', [
      { persona_id: 'research', status: 'active' },
      { persona_id: 'writer', status: 'active' },
      { persona_id: 'old', status: 'disabled' },
    ]);
    const bindings = new Map<string, { agentId: string; personaId: string }>([
      ['session_main', { agentId: 'agent_a', personaId: 'main' }],
      ['session_research', { agentId: 'agent_a', personaId: 'research' }],
      ['session_writer', { agentId: 'agent_a', personaId: 'writer' }],
      ['session_main_2', { agentId: 'agent_a', personaId: 'main' }],
    ]);
    const trustedSessionFor = (sessionId: string) => {
      const binding = bindings.get(sessionId);
      assert.ok(binding, `missing fake binding for ${sessionId}`);
      return createTrustedSession({
        root,
        agentId: binding.agentId,
        personaId: binding.personaId,
        sessionId,
      });
    };
    const createBound = (sessionId: string, title: string) =>
      withLock(root, (lock) =>
        new MemoryService({
          root,
          agentId: 'agent_a',
          lock,
          trustedSession: trustedSessionFor(sessionId),
        }).create({ contentClass: 'distilled', kind: 'event', title, body: `${title} body` }),
      );
    const main = createBound('session_main', 'main card');
    const research = createBound('session_research', 'research card');
    const writer = createBound('session_writer', 'writer card');
    const main2 = createBound('session_main_2', 'main card 2');
    assert.equal(bindings.get('session_main_2')!.agentId, 'agent_a');
    assert.equal((main2.meta as { personaId: string }).personaId, 'main');
    assert.equal((main.meta as { personaId: string }).personaId, 'main');
    assert.equal((research.meta as { personaId: string }).personaId, 'research');
    assert.equal((writer.meta as { personaId: string }).personaId, 'writer');

    assert.throws(
      () =>
        withLock(root, (lock) =>
          new MemoryService({ root, agentId: 'agent_a', lock }).create({
            contentClass: 'distilled',
            kind: 'event',
            title: 'unbound',
            body: 'body',
          }),
        ),
      { name: 'SecurityError' },
    );
    assert.throws(
      () => boundedSession(root, 'old', 'session-old'),
      { name: 'ValidationError' },
    );

    const service = new MemoryService({ root, agentId: 'agent_a' });
    assert.equal(service.list().filter((record) => record.meta.schemaVersion === 2).length, 4);
    assert.deepEqual(
      service.list().map((record) => (record.meta.schemaVersion === 2 ? record.meta.personaId : null)).sort(),
      ['main', 'main', 'research', 'writer'],
    );
    const exportOut = join(tempDir(), 'export.zip');
    const exported = createAgentExport({ root, agentId: 'agent_a', outputPath: exportOut, formatVersion: 2 });
    assert.equal(exported.v2_count, 4);
    const jsonl = readStoredZip(readFileSync(exportOut))
      .entries.find((entry) => entry.name === 'memories.jsonl')!
      .data.toString('utf8');
    for (const persona of ['main', 'research', 'writer']) {
      assert.match(jsonl, new RegExp(`"personaId":"${persona}"`));
    }
    for (const session of ['session_main', 'session_main_2', 'session_research', 'session_writer']) {
      assert.doesNotMatch(jsonl, new RegExp(session));
    }
  });

  test('e2e4_persona_source_is_immutable_across_status_and_export', () => {
    const root = tempDir();
    init(root);
    addPersonas(root, 'agent_a', [{ persona_id: 'research', status: 'active' }]);
    const a = createV2(root, 'main', 'A');
    const b = createV2(root, 'research', 'B');
    const archived = withLock(root, (lock) =>
      new MemoryService({
        root,
        agentId: 'agent_a',
        lock,
        trustedSession: boundedSession(root, 'research', 'session-research'),
      }).archive(b.meta.id),
    );
    assert.equal(archived.meta.schemaVersion, 2);
    assert.equal(archived.meta.schemaVersion === 2 && archived.meta.personaId, 'research');
    const unarchived = withLock(root, (lock) =>
      new MemoryService({
        root,
        agentId: 'agent_a',
        lock,
        trustedSession: boundedSession(root, 'research', 'session-research'),
      }).unarchive(b.meta.id),
    );
    assert.equal(unarchived.meta.schemaVersion === 2 && unarchived.meta.personaId, 'research');

    const diskA = parseStoredCard(readFileSync(a.filePath, 'utf8'), a.filePath);
    assert.equal(diskA.meta.schemaVersion === 2 && diskA.meta.personaId, 'main');
    const diskB = parseStoredCard(readFileSync(b.filePath, 'utf8'), b.filePath);
    assert.equal(diskB.meta.schemaVersion === 2 && diskB.meta.personaId, 'research');

    const exportOut = join(tempDir(), 'export.zip');
    createAgentExport({ root, agentId: 'agent_a', outputPath: exportOut, formatVersion: 2 });
    const jsonl = readStoredZip(readFileSync(exportOut))
      .entries.find((entry) => entry.name === 'memories.jsonl')!
      .data.toString('utf8');
    assert.match(jsonl, /"id":"mem-[^"]+","agent_id":"agent_a","meta":\{[^}]*"personaId":"main"/);
    assert.match(jsonl, /"personaId":"research"/);
  });
});

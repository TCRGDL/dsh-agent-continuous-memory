import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, describe, test } from 'node:test';
import { MemoryService, LEGACY_MAINTENANCE } from '../src/core/memory-service.ts';
import { createTrustedSession } from '../src/core/trusted-session.ts';
import { AgentLock } from '../src/core/lock.ts';
import { sha256 } from '../src/core/hash.ts';
import { parseStoredCard, serializeMemory } from '../src/storage/frontmatter.ts';
import { projectMemory } from '../src/core/memory-view.ts';
import { ensureIndex } from '../src/indexing/indexer.ts';
import { createRootBackup } from '../src/backup/create.ts';
import { createAgentExport } from '../src/backup/export.ts';
import { readStoredZip } from '../src/backup/archive.ts';
import { createZip } from '../src/review/zip.ts';
import { verifyArchive } from '../src/backup/verify.ts';
import type { V2Meta } from '../src/core/memory-types.ts';

const dirs: string[] = [];

function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'acm-v2-'));
  dirs.push(dir);
  return dir;
}

after(() => {
  for (const dir of dirs) rmSync(dir, { recursive: true, force: true });
});

const CREATED = '2026-11-13T00:00:00.000Z';

function workspaceJson(agentId: string, researchStatus: 'active' | 'disabled' | null): string {
  const personas = [
    { persona_id: 'main', display_name: agentId, status: 'active', created_at: CREATED },
    ...(researchStatus === null
      ? []
      : [
          {
            persona_id: 'research',
            display_name: 'Research',
            status: researchStatus,
            created_at: CREATED,
          },
        ]),
  ];
  return `${JSON.stringify(
    {
      format: 'agentmemory-workspace',
      format_version: 1,
      agent_id: agentId,
      display_name: agentId,
      created_at: CREATED,
      template_version: 1,
      main_persona_id: 'main',
      personas,
    },
    null,
    2,
  )}\n`;
}

function installWorkspace(
  root: string,
  agentId: string,
  researchStatus: 'active' | 'disabled' | null = null,
): void {
  const bytes = Buffer.from(workspaceJson(agentId, researchStatus), 'utf8');
  writeFileSync(join(root, 'agents', agentId, 'workspace.json'), bytes);
  writeFileSync(
    join(root, 'workspace-registry.json'),
    `${JSON.stringify(
      {
        format: 'agentmemory-workspace-registry',
        format_version: 1,
        updated_at: CREATED,
        agents: {
          [agentId]: {
            workspace_sha256: sha256(bytes),
            initialized_at: CREATED,
            template_version: 1,
          },
        },
      },
      null,
      2,
    )}\n`,
    'utf8',
  );
}

function fixture(researchStatus: 'active' | 'disabled' | null = null) {
  const root = tempDir();
  const lock = AgentLock.acquire(root);
  const legacy = new MemoryService({
    root,
    agentId: 'agent_a',
    [LEGACY_MAINTENANCE]: true,
    lock,
  });
  legacy.init();
  installWorkspace(root, 'agent_a', researchStatus);
  const session = createTrustedSession({
    root,
    agentId: 'agent_a',
    personaId: 'main',
    sessionId: 'session-test',
  });
  const service = new MemoryService({ root, agentId: 'agent_a', trustedSession: session, lock });
  return { root, service, legacy, session, lock };
}

function create(service: MemoryService, title: string) {
  return service.create({
    contentClass: 'distilled',
    kind: 'event',
    title,
    body: `${title} body`,
  });
}

describe('memory card schema v2', () => {
  test('v2_create_writes_schema_v2_and_persona', () => {
    const f = fixture();
    const record = create(f.service, 'v2 card');
    assert.equal(record.meta.schemaVersion, 2);
    assert.equal(record.meta.schemaVersion === 2 && record.meta.personaId, 'main');
    const disk = parseStoredCard(readFileSync(record.filePath, 'utf8'), record.filePath);
    assert.equal(disk.meta.schemaVersion, 2);
    assert.equal(disk.meta.schemaVersion === 2 && disk.meta.personaId, 'main');
    assert.match(readFileSync(record.filePath, 'utf8'), /schema_version: "2"/);
    assert.match(readFileSync(record.filePath, 'utf8'), /persona_id: "main"/);

    const view = projectMemory(record);
    assert.equal(view.schemaVersion, 2);
    assert.equal(view.personaId, 'main');
    const index = ensureIndex(f.service.store);
    assert.equal(index.entries[0]?.personaId, 'main');
    assert.equal(f.service.search('v2 card')[0]?.entry.personaId, 'main');
  });

  test('v2_create_requires_trusted_session', () => {
    const root = tempDir();
    const lock = AgentLock.acquire(root);
    const service = new MemoryService({ root, agentId: 'agent_a', lock });
    assert.throws(
      () => create(service, 'blocked'),
      { name: 'SecurityError' },
    );
    assert.equal(service.store.scan().records.length, 0);
    lock.release();
  });

  test('v2_create_rejects_disabled_persona', () => {
    const f = fixture('disabled');
    assert.throws(
      () =>
        createTrustedSession({
          root: f.root,
          agentId: 'agent_a',
          personaId: 'research',
          sessionId: 'session-test',
        }),
      { name: 'ValidationError' },
    );
    const created = new MemoryService({
      root: f.root,
      agentId: 'agent_a',
      trustedSession: f.session,
      lock: f.lock,
    }).create({
      contentClass: 'distilled',
      kind: 'event',
      title: 'trusted persona wins',
      body: 'body',
      // @ts-expect-error persona is not a model-controllable input
      personaId: 'research',
    });
    assert.equal(created.meta.schemaVersion, 2);
    assert.equal(created.meta.schemaVersion === 2 && created.meta.personaId, 'main');
  });

  test('v2_archive_preserves_persona_and_schema', () => {
    const f = fixture();
    const record = create(f.service, 'archive me');
    const archived = f.service.archive(record.meta.id);
    assert.equal(archived.meta.schemaVersion, 2);
    assert.equal(archived.meta.schemaVersion === 2 && archived.meta.personaId, 'main');
    const disk = parseStoredCard(readFileSync(archived.filePath, 'utf8'), archived.filePath);
    assert.equal(disk.meta.schemaVersion, 2);
    assert.equal(disk.meta.schemaVersion === 2 && disk.meta.personaId, 'main');
    assert.equal(disk.meta.schemaVersion === 2 && disk.meta.status, 'archived');
  });

  test('v2_status_update_requires_trusted_session', () => {
    const f = fixture();
    const record = create(f.service, 'no session');
    const noSession = new MemoryService({ root: f.root, agentId: 'agent_a', lock: f.lock });
    assert.throws(() => noSession.archive(record.meta.id), { name: 'SecurityError' });
    const reread = f.service.read(record.meta.id);
    assert.equal(reread.meta.schemaVersion, 2);
    if (reread.meta.schemaVersion === 2) assert.equal(reread.meta.status, 'active');
  });

  test('v1_update_with_trusted_session_stays_v1', () => {
    const f = fixture();
    const v1 = create(f.legacy, 'v1 card');
    assert.equal(v1.meta.schemaVersion, 1);
    const updated = f.service.archive(v1.meta.id);
    assert.equal(updated.meta.schemaVersion, 1);
    assert.equal('personaId' in updated.meta, false);
    assert.match(readFileSync(updated.filePath, 'utf8'), /schema_version: "1"/);
    assert.doesNotMatch(readFileSync(updated.filePath, 'utf8'), /persona_id/);
  });

  test('v2_serializer_roundtrips_persona', () => {
    const f = fixture();
    const record = create(f.service, 'roundtrip');
    const meta = record.meta as V2Meta;
    const text = serializeMemory(meta, record.body);
    const parsed = parseStoredCard(text, 'roundtrip.md');
    assert.equal(parsed.meta.schemaVersion, 2);
    assert.equal(parsed.meta.schemaVersion === 2 && parsed.meta.personaId, 'main');
    assert.equal(parsed.body, record.body);
  });

  test('v2_parser_rejects_unknown_field_and_missing_persona', () => {
    const f = fixture();
    const record = create(f.service, 'strict');
    const text = readFileSync(record.filePath, 'utf8');
    assert.throws(
      () => parseStoredCard(text.replace('persona_id: "main"', 'persona_id: "main"\nextra: "x"'), 'strict.md'),
      { name: 'ValidationError' },
    );
    assert.throws(
      () => parseStoredCard(text.replace('persona_id: "main"\n', ''), 'strict.md'),
      { name: 'ValidationError' },
    );
  });

  test('backup_counts_v2_cards', () => {
    const f = fixture();
    create(f.legacy, 'legacy-era v1');
    create(f.service, 'v2 card');
    f.lock.release();
    const lock = AgentLock.acquire(f.root);
    try {
      const output = join(tempDir(), 'backup.zip');
      const manifest = createRootBackup({ root: f.root, outputPath: output, lock, formatVersion: 2 });
      assert.equal(manifest.format_version, 2);
      assert.equal(manifest.agents.length, 1);
      assert.equal(manifest.agents[0]?.v2_count, 1);
      assert.equal(manifest.agents[0]?.v1_count, 1);
      assert.equal(manifest.agents[0]?.memory_count, 2);
      assert.equal(verifyArchive(readFileSync(output), 'agentmemory-backup').valid, true);
    } finally {
      lock.release();
    }
  });
  test('v2_export_includes_persona_and_count', () => {
    const f = fixture();
    create(f.service, 'export v2');
    f.lock.release();
    const output = join(tempDir(), 'export.zip');
    const manifest = createAgentExport({
      root: f.root,
      agentId: 'agent_a',
      outputPath: output,
      formatVersion: 2,
    });
    assert.equal(manifest.format_version, 2);
    assert.equal(manifest.v2_count, 1);
    assert.equal(verifyArchive(readFileSync(output), 'agentmemory-export').valid, true);
  });

  test('cli_write_without_legacy_maintenance_is_rejected', () => {
    const root = tempDir();
    const cli = join(process.cwd(), 'src', 'cli.ts');
    const result = spawnSync(
      process.execPath,
      [
        cli,
        'write',
        '--root',
        root,
        '--agent',
        'agent_a',
        '--kind',
        'event',
        '--title',
        'blocked',
        '--source',
        's1',
        '--content-class',
        'distilled',
        '--body',
        'body',
      ],
      { encoding: 'utf8', env: { ...process.env, AGENT_MEMORY_ROOT: root } },
    );
    assert.equal(result.status, 1);
    assert.match(String(result.stderr), /SECURITY/);
  });

  test('plain_object_session_is_not_trusted', () => {
    const root = tempDir();
    assert.throws(
      () =>
        new MemoryService({
          root,
          agentId: 'agent_a',
          trustedSession: {
            agentId: 'agent_a',
            personaId: 'main',
            sessionId: 'forged',
          } as never,
        }),
      { name: 'ValidationError' },
    );
  });

  test('backup_verifier_rejects_tampered_v2_count', () => {
    const f = fixture();
    create(f.legacy, 'v1 card');
    create(f.service, 'v2 card');
    f.lock.release();
    const lock = AgentLock.acquire(f.root);
    try {
      const output = join(tempDir(), 'backup.zip');
      createRootBackup({ root: f.root, outputPath: output, lock, formatVersion: 2 });
      const archive = readStoredZip(readFileSync(output));
      const entries = archive.entries.map((entry) => ({ name: entry.name, data: entry.data }));
      const manifestEntry = entries.find((entry) => entry.name === 'manifest.json')!;
      const manifest = JSON.parse(manifestEntry.data.toString('utf8')) as {
        agents: Array<Record<string, unknown>>;
      };
      manifest.agents[0]!['v2_count'] = 0;
      manifest.agents[0]!['memory_count'] = 1;
      manifestEntry.data = Buffer.from(JSON.stringify(manifest, null, 2) + '\n', 'utf8');
      const tampered = createZip(entries);
      assert.equal(verifyArchive(tampered, 'agentmemory-backup').valid, false);
    } finally {
      lock.release();
    }
  });

});

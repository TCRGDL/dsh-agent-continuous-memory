import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, describe, test } from 'node:test';
import { MemoryService } from '../src/core/memory-service.ts';
import { testService } from '../support/service-fixture.ts';
import { AgentLock } from '../src/core/lock.ts';
import { sha256 } from '../src/core/hash.ts';
import { createRootBackup } from '../src/backup/create.ts';
import { verifyArchive } from '../src/backup/verify.ts';
import { readStoredZip } from '../src/backup/archive.ts';
import { createZip } from '../src/review/zip.ts';

const dirs: string[] = [];

function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'acm-v2-'));
  dirs.push(dir);
  return dir;
}

after(() => {
  for (const dir of dirs) rmSync(dir, { recursive: true, force: true });
});

const CREATED = '2026-11-10T00:00:00.000Z';

function workspaceJson(agentId: string, extra: boolean): string {
  const personas = [
    {
      persona_id: 'main',
      display_name: agentId,
      status: 'active',
      created_at: CREATED,
      config_ref: 'host:default',
    },
    ...(extra
      ? [
          {
            persona_id: 'research',
            display_name: '研究面',
            status: 'active',
            created_at: CREATED,
            config_ref: 'host:research',
          },
        ]
      : []),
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

function registryJson(entries: Array<{ agentId: string; hash: string }>): string {
  return `${JSON.stringify(
    {
      format: 'agentmemory-workspace-registry',
      format_version: 1,
      updated_at: CREATED,
      agents: Object.fromEntries(
        entries.map((entry) => [
          entry.agentId,
          {
            workspace_sha256: entry.hash,
            initialized_at: CREATED,
            template_version: 1,
          },
        ]),
      ),
    },
    null,
    2,
  )}\n`;
}

interface Fixture {
  root: string;
  lock: AgentLock;
  service: MemoryService;
  output: string;
}

function fixture(withCard = true): Fixture {
  const root = tempDir();
  const lock = AgentLock.acquire(root);
  const service = testService({ root, agentId: 'agent_a', lock });
  service.init();
  if (withCard) {
    service.create({ contentClass: 'distilled', kind: 'event', title: 'card', body: 'body' });
  }
  return { root, lock, service, output: join(tempDir(), 'backup.zip') };
}

function initializeWorkspace(f: Fixture, extraPersona = false): string {
  const bytes = Buffer.from(workspaceJson('agent_a', extraPersona), 'utf8');
  writeFileSync(join(f.service.store.agentDirPath(), 'workspace.json'), bytes);
  writeFileSync(
    join(f.root, 'workspace-registry.json'),
    registryJson([{ agentId: 'agent_a', hash: sha256(bytes) }]),
    'utf8',
  );
  return sha256(bytes);
}

function create(f: Fixture) {
  return createRootBackup({ root: f.root, outputPath: f.output, lock: f.lock, formatVersion: 2 });
}

describe('backup v2 workspace/registry', () => {
  test('backup_v2_initialized_workspace_roundtrip', () => {
    const f = fixture();
    initializeWorkspace(f, true);
    const manifest = create(f);

    assert.equal(manifest.format_version, 2);
    assert.equal(manifest.workspace_registry, 'present');
    const agent = manifest.agents[0]!;
    assert.equal(agent.workspace?.state, 'initialized');
    assert.equal(agent.workspace?.main_persona_id, 'main');
    assert.equal(agent.workspace?.persona_count, 2);
    assert.equal(agent.v2_count, 0);
    assert.equal(verifyArchive(readFileSync(f.output), 'agentmemory-backup').valid, true);
    finallyRelease(f);
  });

  test('backup_v2_pre_workspace_root_is_valid', () => {
    const f = fixture();
    const manifest = create(f);
    assert.equal(manifest.format_version, 2);
    assert.equal(manifest.workspace_registry, 'absent');
    assert.equal(manifest.agents[0]!.workspace?.state, 'pre_workspace_root');
    assert.equal(verifyArchive(readFileSync(f.output), 'agentmemory-backup').valid, true);
    finallyRelease(f);
  });

  test('backup_v2_uninitialized_agent_with_registry', () => {
    const f = fixture();
    writeFileSync(join(f.root, 'workspace-registry.json'), registryJson([]), 'utf8');
    const manifest = create(f);
    assert.equal(manifest.agents[0]!.workspace?.state, 'uninitialized');
    assert.equal(manifest.agents[0]!.workspace?.present, false);
    assert.equal(verifyArchive(readFileSync(f.output), 'agentmemory-backup').valid, true);
    finallyRelease(f);
  });

  test('backup_rejects_workspace_without_registry', () => {
    const f = fixture();
    writeFileSync(join(f.service.store.agentDirPath(), 'workspace.json'), workspaceJson('agent_a', false));
    assert.throws(() => create(f), { name: 'IntegrityError' });
    finallyRelease(f);
  });

  test('backup_rejects_registered_agent_missing_workspace', () => {
    const f = fixture();
    writeFileSync(
      join(f.root, 'workspace-registry.json'),
      registryJson([{ agentId: 'agent_a', hash: sha256(Buffer.from('x')) }]),
      'utf8',
    );
    assert.throws(() => create(f), { name: 'IntegrityError' });
    finallyRelease(f);
  });

  test('backup_rejects_workspace_hash_mismatch', () => {
    const f = fixture();
    const bytes = Buffer.from(workspaceJson('agent_a', false), 'utf8');
    writeFileSync(join(f.service.store.agentDirPath(), 'workspace.json'), bytes);
    writeFileSync(
      join(f.root, 'workspace-registry.json'),
      registryJson([{ agentId: 'agent_a', hash: '0'.repeat(64) }]),
      'utf8',
    );
    assert.throws(() => create(f), { name: 'IntegrityError' });
    finallyRelease(f);
  });

  test('backup_rejects_unregistered_workspace', () => {
    const f = fixture();
    writeFileSync(join(f.service.store.agentDirPath(), 'workspace.json'), workspaceJson('agent_a', false));
    writeFileSync(join(f.root, 'workspace-registry.json'), registryJson([]), 'utf8');
    assert.throws(() => create(f), { name: 'IntegrityError' });
    finallyRelease(f);
  });

  test('backup_v2_verifier_rejects_tampered_workspace_bytes', () => {
    const f = fixture();
    initializeWorkspace(f);
    create(f);
    const archive = readStoredZip(readFileSync(f.output));
    const entries = archive.entries.map((entry) =>
      entry.name === 'snapshot/agents/agent_a/workspace.json'
        ? { name: entry.name, data: Buffer.from(entry.data.toString('utf8').replace('agent_a', 'agent_b')) }
        : { name: entry.name, data: entry.data },
    );
    const tampered = createZip(entries);
    assert.equal(verifyArchive(tampered, 'agentmemory-backup').valid, false);
    finallyRelease(f);
  });

  test('backup_v2_verifier_rejects_missing_registry_payload', () => {
    const f = fixture();
    initializeWorkspace(f);
    create(f);
    const archive = readStoredZip(readFileSync(f.output));
    const entries = archive.entries
      .filter((entry) => entry.name !== 'snapshot/workspace-registry.json')
      .map((entry) => ({ name: entry.name, data: entry.data }));
    const tampered = createZip(entries);
    assert.equal(verifyArchive(tampered, 'agentmemory-backup').valid, false);
    finallyRelease(f);
  });

  test('backup_v2_verifier_rejects_unlisted_workspace_payload', () => {
    const f = fixture();
    create(f); // pre-workspace root has no workspace payload
    const archive = readStoredZip(readFileSync(f.output));
    const entries = archive.entries
      .map((entry) => ({ name: entry.name, data: entry.data }))
      .concat([
        {
          name: 'snapshot/agents/agent_a/workspace.json',
          data: Buffer.from(workspaceJson('agent_a', false), 'utf8'),
        },
      ]);
    assert.equal(verifyArchive(createZip(entries), 'agentmemory-backup').valid, false);
    finallyRelease(f);
  });

  test('backup_v2_verifier_accepts_valid_archive_with_workspace', () => {
    const f = fixture();
    initializeWorkspace(f);
    create(f);
    const report = verifyArchive(readFileSync(f.output), 'agentmemory-backup');
    assert.equal(report.valid, true, report.errors.join('\n'));
    assert.equal(report.manifest?.format_version, 2);
    finallyRelease(f);
  });
  test('backup_v2_verifier_rejects_unknown_manifest_field', () => {
    const f = fixture();
    initializeWorkspace(f);
    create(f);
    const archive = readStoredZip(readFileSync(f.output));
    const entries = archive.entries.map((entry) => ({ name: entry.name, data: entry.data }));
    const manifestEntry = entries.find((entry) => entry.name === 'manifest.json')!;
    const manifest = JSON.parse(manifestEntry.data.toString('utf8')) as Record<string, unknown>;
    manifest['unexpected_field'] = true;
    manifestEntry.data = Buffer.from(JSON.stringify(manifest, null, 2) + '\n');
    assert.equal(verifyArchive(createZip(entries), 'agentmemory-backup').valid, false);
    finallyRelease(f);
  });

  test('backup_v2_verifier_rejects_count_mismatch', () => {
    const f = fixture();
    initializeWorkspace(f);
    create(f);
    const archive = readStoredZip(readFileSync(f.output));
    const entries = archive.entries.map((entry) => ({ name: entry.name, data: entry.data }));
    const manifestEntry = entries.find((entry) => entry.name === 'manifest.json')!;
    const manifest = JSON.parse(manifestEntry.data.toString('utf8')) as {
      agents: Array<Record<string, unknown>>;
    };
    manifest.agents[0]!['v2_count'] = 1;
    manifestEntry.data = Buffer.from(JSON.stringify(manifest, null, 2) + '\n');
    assert.equal(verifyArchive(createZip(entries), 'agentmemory-backup').valid, false);
    finallyRelease(f);
  });

  test('backup_v2_verifier_rejects_v1_manifest_with_workspace_payload', () => {
    const f = fixture();
    initializeWorkspace(f);
    create(f);
    const archive = readStoredZip(readFileSync(f.output));
    const entries = archive.entries.map((entry) => ({ name: entry.name, data: entry.data }));
    const manifestEntry = entries.find((entry) => entry.name === 'manifest.json')!;
    const manifest = JSON.parse(manifestEntry.data.toString('utf8')) as Record<string, unknown>;
    manifest['format_version'] = 1;
    delete manifest['workspace_registry'];
    manifestEntry.data = Buffer.from(JSON.stringify(manifest, null, 2) + '\n');
    assert.equal(verifyArchive(createZip(entries), 'agentmemory-backup').valid, false);
    finallyRelease(f);
  });

  test('backup_v2_verifier_rejects_registry_hash_mismatch', () => {
    const f = fixture();
    initializeWorkspace(f);
    create(f);
    const archive = readStoredZip(readFileSync(f.output));
    const entries = archive.entries.map((entry) => ({ name: entry.name, data: entry.data }));
    const registryEntry = entries.find((entry) => entry.name === 'snapshot/workspace-registry.json')!;
    const registry = JSON.parse(registryEntry.data.toString('utf8')) as {
      agents: Record<string, { workspace_sha256: string }>;
    };
    registry.agents['agent_a']!.workspace_sha256 = '0'.repeat(64);
    registryEntry.data = Buffer.from(JSON.stringify(registry, null, 2) + '\n');
    const manifestEntry = entries.find((entry) => entry.name === 'manifest.json')!;
    const manifest = JSON.parse(manifestEntry.data.toString('utf8')) as {
      files: Array<{ path: string; bytes: number; sha256: string }>;
    };
    const record = manifest.files.find((file) => file.path === 'snapshot/workspace-registry.json')!;
    record.bytes = registryEntry.data.length;
    record.sha256 = sha256(registryEntry.data);
    manifestEntry.data = Buffer.from(JSON.stringify(manifest, null, 2) + '\n');
    assert.equal(verifyArchive(createZip(entries), 'agentmemory-backup').valid, false);
    finallyRelease(f);
  });

  test('backup_rejects_registry_entry_for_missing_agent', () => {
    const f = fixture();
    writeFileSync(
      join(f.root, 'workspace-registry.json'),
      registryJson([{ agentId: 'agent_b', hash: sha256(Buffer.from('x')) }]),
      'utf8',
    );
    assert.throws(() => create(f), { name: 'IntegrityError' });
    finallyRelease(f);
  });

  test('backup_v2_verifier_rejects_v2_count_on_non_initialized_agent', () => {
    const f = fixture();
    create(f); // pre_workspace_root: present=false
    const archive = readStoredZip(readFileSync(f.output));
    const entries = archive.entries.map((entry) => ({ name: entry.name, data: entry.data }));
    const manifestEntry = entries.find((entry) => entry.name === 'manifest.json')!;
    const manifest = JSON.parse(manifestEntry.data.toString('utf8')) as {
      agents: Array<Record<string, unknown> & { memory_count: number; legacy_count: number; v1_count: number }>;
    };
    const agent = manifest.agents[0]!;
    agent['v2_count'] = 1;
    agent['memory_count'] = agent.legacy_count + agent.v1_count + 1;
    manifestEntry.data = Buffer.from(JSON.stringify(manifest, null, 2) + '\n');
    const report = verifyArchive(createZip(entries), 'agentmemory-backup');
    assert.equal(report.valid, false);
    assert.match(report.errors.join('\n'), /v2_count must be 0/);
    finallyRelease(f);
  });

  test('backup_v2_verifier_rejects_initialized_agent_without_registry', () => {
    const f = fixture();
    initializeWorkspace(f);
    create(f);
    const archive = readStoredZip(readFileSync(f.output));
    const entries = archive.entries.map((entry) => ({ name: entry.name, data: entry.data }));
    const manifestEntry = entries.find((entry) => entry.name === 'manifest.json')!;
    const manifest = JSON.parse(manifestEntry.data.toString('utf8')) as {
      workspace_registry: string;
      files: Array<{ path: string; bytes: number; sha256: string }>;
    };
    manifest.workspace_registry = 'absent';
    manifest.files = manifest.files.filter((file) => file.path !== 'snapshot/workspace-registry.json');
    manifestEntry.data = Buffer.from(JSON.stringify(manifest, null, 2) + '\n');
    const output = entries.filter((entry) => entry.name !== 'snapshot/workspace-registry.json');
    const report = verifyArchive(createZip(output), 'agentmemory-backup');
    assert.equal(report.valid, false);
    assert.match(report.errors.join('\n'), /initialized agent agent_a requires workspace-registry/);
    finallyRelease(f);
  });

  test('backup_v2_verifier_rejects_workspace_payload_for_undeclared_agent', () => {
    const f = fixture();
    create(f); // pre_workspace_root, no workspace payloads
    const archive = readStoredZip(readFileSync(f.output));
    const entries = archive.entries.map((entry) => ({ name: entry.name, data: entry.data }));
    const manifestEntry = entries.find((entry) => entry.name === 'manifest.json')!;
    const manifest = JSON.parse(manifestEntry.data.toString('utf8')) as {
      files: Array<{ path: string; bytes: number; sha256: string }>;
    };
    const payload = Buffer.from(workspaceJson('agent_b', false), 'utf8');
    entries.push({ name: 'snapshot/agents/agent_b/workspace.json', data: payload });
    manifest.files.push({
      path: 'snapshot/agents/agent_b/workspace.json',
      bytes: payload.length,
      sha256: sha256(payload),
    });
    manifestEntry.data = Buffer.from(JSON.stringify(manifest, null, 2) + '\n');
    const report = verifyArchive(createZip(entries), 'agentmemory-backup');
    assert.equal(report.valid, false);
    const messages = report.errors.join('\n');
    assert.match(messages, /not declared in the manifest|non-initialized agent/);
    assert.doesNotMatch(messages, /payload file not listed in manifest/);
    finallyRelease(f);
  });

  test('backup_invalid_workspace_is_integrity_error', () => {
    const f = fixture();
    const bad = Buffer.from('{not json', 'utf8');
    writeFileSync(join(f.service.store.agentDirPath(), 'workspace.json'), bad);
    writeFileSync(
      join(f.root, 'workspace-registry.json'),
      registryJson([{ agentId: 'agent_a', hash: sha256(bad) }]),
      'utf8',
    );
    assert.throws(() => create(f), { name: 'IntegrityError' });
    finallyRelease(f);
  });

  test('backup_invalid_registry_is_integrity_error', () => {
    const f = fixture();
    writeFileSync(join(f.root, 'workspace-registry.json'), '{not json', 'utf8');
    assert.throws(() => create(f), { name: 'IntegrityError' });
    finallyRelease(f);
  });

  test('backup_unknown_agent_entry_stays_validation_error', () => {
    const f = fixture();
    writeFileSync(join(f.service.store.agentDirPath(), 'notes.txt'), 'x', 'utf8');
    assert.throws(() => create(f), { name: 'ValidationError' });
    finallyRelease(f);
  });

});

function finallyRelease(f: Fixture): void {
  f.lock.release();
}

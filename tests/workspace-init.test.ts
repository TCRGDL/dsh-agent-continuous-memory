import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import {
  existsSync,
  linkSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
  readdirSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, describe, test } from 'node:test';
import { AgentLock } from '../src/core/lock.ts';
import { MemoryService } from '../src/core/memory-service.ts';
import { testService } from '../support/service-fixture.ts';
import { sha256 } from '../src/core/hash.ts';
import {
  __setWorkspaceRegistryWriterForTests,
  initAgentWorkspace,
  migrateAgentWorkspace,
} from '../src/workspace/initialize.ts';
import { parseWorkspace, parseWorkspaceRegistry } from '../src/backup/workspace.ts';
import { assertInteractiveTty } from '../src/workspace/tty.ts';
import { createRootBackup } from '../src/backup/create.ts';
import { verifyArchive } from '../src/backup/verify.ts';

const dirs: string[] = [];
const CLI = join(process.cwd(), 'src', 'cli.ts');
const TTY_CLI = join(process.cwd(), 'support', 'tty-cli.mjs');

function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'acm-init-'));
  dirs.push(dir);
  return dir;
}

after(() => {
  for (const dir of dirs) rmSync(dir, { recursive: true, force: true });
});

interface Fixture {
  root: string;
  lock: AgentLock;
}

function fixture(withRoot = true): Fixture {
  const root = tempDir();
  const lock = AgentLock.acquire(root, { command: 'agent test' });
  void withRoot;
  return { root, lock };
}

function workspaceBytes(root: string, agentId: string): Buffer {
  return readFileSync(join(root, 'agents', agentId, 'workspace.json'));
}

function registryBytes(root: string): Buffer {
  return readFileSync(join(root, 'workspace-registry.json'));
}

function runCli(
  args: string[],
  tty = true,
): { status: number | null; stdout: string; stderr: string } {
  const entry = tty ? TTY_CLI : CLI;
  const result = spawnSync(process.execPath, [entry, ...args], {
    encoding: 'utf8',
    cwd: process.cwd(),
    env: { ...process.env, AGENT_MEMORY_ROOT: '' },
  });
  return { status: result.status, stdout: String(result.stdout), stderr: String(result.stderr) };
}


function makeWorkspace(agentId: string): Buffer {
  return Buffer.from(
    JSON.stringify({
      format: 'agentmemory-workspace',
      format_version: 1,
      agent_id: agentId,
      display_name: agentId,
      created_at: '2026-11-11T00:00:00.000Z',
      template_version: 1,
      main_persona_id: 'main',
      personas: [
        {
          persona_id: 'main',
          display_name: agentId,
          status: 'active',
          created_at: '2026-11-11T00:00:00.000Z',
        },
      ],
    }),
    'utf8',
  );
}


function addUnregisteredWorkspaceFiles(root: string, agentId: string): string {
  const dir = join(root, 'agents', agentId);
  mkdirSync(join(dir, 'memories'), { recursive: true });
  writeFileSync(join(dir, 'workspace.json'), makeWorkspace(agentId));
  return dir;
}

function addUnregisteredWorkspace(root: string, agentId: string): void {
  const dir = join(root, 'agents', agentId);
  mkdirSync(join(dir, 'memories'), { recursive: true });
  writeFileSync(join(dir, 'workspace.json'), makeWorkspace(agentId));
}

function addLegacyDir(root: string, agentId: string): string {
  const dir = join(root, 'agents', agentId);
  mkdirSync(join(dir, 'memories'), { recursive: true });
  return dir;
}

describe('agent workspace initialization', () => {
  test('workspace_init_creates_minimal_workspace_and_registry', () => {
    const f = fixture();
    const result = initAgentWorkspace({ root: f.root, agentId: 'agent_a', lock: f.lock });
    assert.equal(result.status, 'created');

    const agentDir = join(f.root, 'agents', 'agent_a');
    for (const name of ['workspace.json', 'identity.md', 'current.md', 'memories']) {
      assert.equal(existsSync(join(agentDir, name)), true, name);
    }
    const workspace = parseWorkspace(workspaceBytes(f.root, 'agent_a'), 'agent_a');
    assert.equal(workspace.mainPersonaId, 'main');
    assert.equal(workspace.personas.length, 1);
    assert.equal(workspace.personas[0]!.personaId, 'main');
    assert.equal(workspace.personas[0]!.status, 'active');

    const registry = parseWorkspaceRegistry(registryBytes(f.root));
    assert.equal(registry.agents.get('agent_a')?.workspaceSha256, sha256(workspaceBytes(f.root, 'agent_a')));
    assert.match(readFileSync(join(agentDir, 'identity.md'), 'utf8'), /No self-description/);
    assert.equal(readFileSync(join(agentDir, 'current.md'), 'utf8'), '');
    assert.deepEqual(readdirSync(join(agentDir, 'memories')), []);
    f.lock.release();
  });

  test('workspace_init_rejects_invalid_agent_id', () => {
    const f = fixture();
    assert.throws(
      () => initAgentWorkspace({ root: f.root, agentId: '../escape', lock: f.lock }),
      { name: 'ValidationError' },
    );
    f.lock.release();
  });

  test('workspace_init_rejects_existing_agent_directory', () => {
    const f = fixture();
    mkdirSync(join(f.root, 'agents', 'agent_a'), { recursive: true });
    assert.throws(
      () => initAgentWorkspace({ root: f.root, agentId: 'agent_a', lock: f.lock }),
      { name: 'IntegrityError' },
    );
    f.lock.release();
  });

  test('workspace_init_is_idempotent_for_an_initialized_agent', () => {
    const f = fixture();
    initAgentWorkspace({ root: f.root, agentId: 'agent_a', lock: f.lock });
    const second = initAgentWorkspace({ root: f.root, agentId: 'agent_a', lock: f.lock });
    assert.equal(second.status, 'already_initialized');
    f.lock.release();
  });

  test('workspace_init_rejects_registry_entry_without_directory', () => {
    const f = fixture();
    initAgentWorkspace({ root: f.root, agentId: 'agent_a', lock: f.lock });
    rmSync(join(f.root, 'agents', 'agent_a'), { recursive: true, force: true });
    assert.throws(
      () => initAgentWorkspace({ root: f.root, agentId: 'agent_a', lock: f.lock }),
      { name: 'IntegrityError' },
    );
    f.lock.release();
  });

  test('workspace_init_rejects_registry_absent_with_other_workspace', () => {
    const f = fixture();
    initAgentWorkspace({ root: f.root, agentId: 'agent_a', lock: f.lock });
    rmSync(join(f.root, 'workspace-registry.json'), { force: true });
    assert.throws(
      () => initAgentWorkspace({ root: f.root, agentId: 'agent_b', lock: f.lock }),
      { name: 'IntegrityError' },
    );
    f.lock.release();
  });

  test('workspace_init_does_not_write_memory_cards', () => {
    const f = fixture();
    initAgentWorkspace({ root: f.root, agentId: 'agent_a', lock: f.lock });
    assert.deepEqual(readdirSync(join(f.root, 'agents', 'agent_a', 'memories')), []);
    f.lock.release();
  });

  test('workspace_migrate_preserves_legacy_data', () => {
    const f = fixture();
    const service = testService({ root: f.root, agentId: 'legacy', lock: f.lock });
    service.init();
    const card = service.create({
      contentClass: 'distilled',
      kind: 'event',
      title: 'old card',
      body: 'old body',
    });
    const before = {
      identity: Buffer.from('# my old identity\n'),
      current: Buffer.from('old current\n'),
    };
    writeFileSync(join(service.store.agentDirPath(), 'identity.md'), before.identity);
    writeFileSync(join(service.store.agentDirPath(), 'current.md'), before.current);

    const result = migrateAgentWorkspace({ root: f.root, agentId: 'legacy', lock: f.lock });
    assert.equal(result.status, 'migrated');
    assert.deepEqual(
      readFileSync(join(f.root, 'agents', 'legacy', 'identity.md')),
      before.identity,
    );
    assert.deepEqual(
      readFileSync(join(f.root, 'agents', 'legacy', 'current.md')),
      before.current,
    );
    assert.equal(existsSync(join(f.root, 'agents', 'legacy', 'memories', `${card.meta.id}.md`)), true);
    assert.equal(parseWorkspace(workspaceBytes(f.root, 'legacy'), 'legacy').mainPersonaId, 'main');
    assert.equal(parseWorkspaceRegistry(registryBytes(f.root)).agents.has('legacy'), true);
    f.lock.release();
  });

  test('workspace_migrate_adopts_workspace_without_registry', () => {
    const f = fixture();
    initAgentWorkspace({ root: f.root, agentId: 'agent_a', lock: f.lock });
    rmSync(join(f.root, 'workspace-registry.json'), { force: true });
    const result = migrateAgentWorkspace({ root: f.root, agentId: 'agent_a', lock: f.lock });
    assert.equal(result.status, 'adopted');
    assert.equal(parseWorkspaceRegistry(registryBytes(f.root)).agents.has('agent_a'), true);
    f.lock.release();
  });

  test('workspace_migrate_rejects_hash_mismatch', () => {
    const f = fixture();
    initAgentWorkspace({ root: f.root, agentId: 'agent_a', lock: f.lock });
    writeFileSync(
      join(f.root, 'workspace-registry.json'),
      JSON.stringify({
        format: 'agentmemory-workspace-registry',
        format_version: 1,
        updated_at: '2026-11-11T00:00:00.000Z',
        agents: {
          agent_a: {
            workspace_sha256: '0'.repeat(64),
            initialized_at: '2026-11-11T00:00:00.000Z',
            template_version: 1,
          },
        },
      }),
      'utf8',
    );
    assert.throws(
      () => migrateAgentWorkspace({ root: f.root, agentId: 'agent_a', lock: f.lock }),
      { name: 'IntegrityError' },
    );
    f.lock.release();
  });

  test('workspace_migrate_rejects_registered_agent_without_workspace', () => {
    const f = fixture();
    mkdirSync(join(f.root, 'agents', 'agent_a', 'memories'), { recursive: true });
    writeFileSync(
      join(f.root, 'workspace-registry.json'),
      JSON.stringify({
        format: 'agentmemory-workspace-registry',
        format_version: 1,
        updated_at: '2026-11-11T00:00:00.000Z',
        agents: {
          agent_a: {
            workspace_sha256: '0'.repeat(64),
            initialized_at: '2026-11-11T00:00:00.000Z',
            template_version: 1,
          },
        },
      }),
      'utf8',
    );
    assert.throws(
      () => migrateAgentWorkspace({ root: f.root, agentId: 'agent_a', lock: f.lock }),
      { name: 'IntegrityError' },
    );
    f.lock.release();
  });

  test('workspace_migrate_rejects_unknown_workspace_state', () => {
    const f = fixture();
    mkdirSync(join(f.root, 'agents', 'agent_a', 'memories'), { recursive: true });
    writeFileSync(join(f.root, 'agents', 'agent_a', 'workspace.json'), '{bad', 'utf8');
    assert.throws(
      () => migrateAgentWorkspace({ root: f.root, agentId: 'agent_a', lock: f.lock }),
      { name: 'IntegrityError' },
    );
    f.lock.release();
  });

  test('workspace_init_rejects_registry_with_inconsistent_existing_entry', () => {
    const f = fixture();
    initAgentWorkspace({ root: f.root, agentId: 'agent_a', lock: f.lock });
    rmSync(join(f.root, 'agents', 'agent_a', 'workspace.json'), { force: true });
    assert.throws(
      () => initAgentWorkspace({ root: f.root, agentId: 'agent_b', lock: f.lock }),
      { name: 'IntegrityError' },
    );
    f.lock.release();
  });

  test('workspace_init_backup_v2_integration', () => {
    const f = fixture();
    initAgentWorkspace({ root: f.root, agentId: 'agent_a', lock: f.lock });
    f.lock.release();
    const backupLock = AgentLock.acquire(f.root, { command: 'backup create' });
    const output = join(tempDir(), 'backup.zip');
    const manifest = createRootBackup({ root: f.root, outputPath: output, lock: backupLock, formatVersion: 2 });
    backupLock.release();
    assert.equal(manifest.format_version, 2);
    assert.equal(manifest.workspace_registry, 'present');
    assert.equal(manifest.agents[0]!.workspace?.state, 'initialized');
    assert.equal(verifyArchive(readFileSync(output), 'agentmemory-backup').valid, true);
  });

  test('cli_agent_init_creates_workspace', () => {
    const root = tempDir();
    const result = runCli(['agent', 'init', '--root', root, '--agent', 'cli_agent']);
    assert.equal(result.status, 0, result.stderr);
    assert.match(result.stdout, /agent created: cli_agent/);
    assert.equal(existsSync(join(root, 'agents', 'cli_agent', 'workspace.json')), true);
    assert.equal(existsSync(join(root, 'workspace-registry.json')), true);
  });

  test('cli_agent_init_requires_explicit_agent', () => {
    const root = tempDir();
    const result = runCli(['agent', 'init', '--root', root]);
    assert.equal(result.status, 2);
    assert.match(result.stderr, /USAGE/);
    assert.equal(existsSync(join(root, 'agents')), false);
  });

  test('cli_agent_init_rejects_unknown_flag', () => {
    const root = tempDir();
    const result = runCli(['agent', 'init', '--root', root, '--agent', 'agent_a', '--force']);
    assert.equal(result.status, 2);
    assert.match(result.stderr, /USAGE/);
  });

  test('workspace_init_requires_held_lock', () => {
    const f = fixture();
    f.lock.release();
    assert.throws(
      () => initAgentWorkspace({ root: f.root, agentId: 'agent_a', lock: f.lock }),
      { name: 'LockError' },
    );
  });

  test('workspace_init_rejects_invalid_registry_without_creating_agent', () => {
    const f = fixture();
    writeFileSync(join(f.root, 'workspace-registry.json'), '{bad', 'utf8');
    assert.throws(
      () => initAgentWorkspace({ root: f.root, agentId: 'agent_a', lock: f.lock }),
      { name: 'IntegrityError' },
    );
    assert.equal(existsSync(join(f.root, 'agents', 'agent_a')), false);
    f.lock.release();
  });

  test('workspace_init_main_persona_cannot_be_disabled', () => {
    const bad = Buffer.from(
      JSON.stringify({
        format: 'agentmemory-workspace',
        format_version: 1,
        agent_id: 'agent_a',
        display_name: 'agent_a',
        created_at: '2026-11-11T00:00:00.000Z',
        template_version: 1,
        main_persona_id: 'main',
        personas: [
          {
            persona_id: 'main',
            display_name: 'agent_a',
            status: 'disabled',
            created_at: '2026-11-11T00:00:00.000Z',
          },
        ],
      }),
      'utf8',
    );
    assert.throws(() => parseWorkspace(bad, 'agent_a'), { name: 'ValidationError' });
  });

  test('cli_agent_init_is_idempotent_for_initialized_agent', () => {
    const root = tempDir();
    const first = runCli(['agent', 'init', '--root', root, '--agent', 'agent_a']);
    assert.equal(first.status, 0, first.stderr);
    const second = runCli(['agent', 'init', '--root', root, '--agent', 'agent_a']);
    assert.equal(second.status, 0, second.stderr);
    assert.match(second.stdout, /agent already_initialized/);
  });

  test('cli_agent_init_rejects_invalid_agent_id', () => {
    const root = tempDir();
    const result = runCli(['agent', 'init', '--root', root, '--agent', '../escape']);
    assert.equal(result.status, 1);
    assert.match(result.stderr, /VALIDATION/);
    assert.equal(existsSync(join(root, 'agents', '..', 'escape')), false);
  });

  test('cli_agent_init_rejects_duplicate_flags', () => {
    const root = tempDir();
    const result = runCli([
      'agent',
      'init',
      '--root',
      root,
      '--agent',
      'agent_a',
      '--agent',
      'agent_b',
    ]);
    assert.equal(result.status, 2);
    assert.match(result.stderr, /USAGE/);
  });

test('agent_commands_reject_non_tty_before_creating_files', () => {
    const root = tempDir();
    const result = runCli(['agent', 'init', '--root', root, '--agent', 'agent_a'], false);
    assert.equal(result.status, 1);
    assert.match(result.stderr, /SECURITY/);
    assert.equal(existsSync(join(root, 'agents')), false);
    assert.equal(existsSync(join(root, 'workspace-registry.json')), false);
    assert.equal(existsSync(join(root, '.lock')), false);
  });

  test('tty_guard_accepts_interactive_streams', () => {
    assert.doesNotThrow(() =>
      assertInteractiveTty({ stdin: { isTTY: true }, stdout: { isTTY: true } }),
    );
    assert.throws(
      () => assertInteractiveTty({ stdin: { isTTY: false }, stdout: { isTTY: true } }),
      { name: 'SecurityError' },
    );
  });

  test('registry_consistency_rejects_unregistered_workspace_before_init', () => {
    const f = fixture();
    initAgentWorkspace({ root: f.root, agentId: 'agent_a', lock: f.lock });
    addUnregisteredWorkspace(f.root, 'agent_b');
    assert.throws(
      () => initAgentWorkspace({ root: f.root, agentId: 'agent_c', lock: f.lock }),
      { name: 'IntegrityError' },
    );
    assert.equal(existsSync(join(f.root, 'agents', 'agent_c')), false);
    assert.equal(parseWorkspaceRegistry(registryBytes(f.root)).agents.has('agent_c'), false);
    f.lock.release();
  });

  test('registry_consistency_rejects_idempotent_init_and_migrate', () => {
    const f = fixture();
    initAgentWorkspace({ root: f.root, agentId: 'agent_a', lock: f.lock });
    addUnregisteredWorkspace(f.root, 'agent_b');
    assert.throws(
      () => initAgentWorkspace({ root: f.root, agentId: 'agent_a', lock: f.lock }),
      { name: 'IntegrityError' },
    );
    assert.throws(
      () => migrateAgentWorkspace({ root: f.root, agentId: 'agent_a', lock: f.lock }),
      { name: 'IntegrityError' },
    );
    f.lock.release();
  });

  test('migrate_adopts_only_the_explicit_unregistered_agent', () => {
    const f = fixture();
    initAgentWorkspace({ root: f.root, agentId: 'agent_a', lock: f.lock });
    addUnregisteredWorkspace(f.root, 'agent_b');
    const result = migrateAgentWorkspace({ root: f.root, agentId: 'agent_b', lock: f.lock });
    assert.equal(result.status, 'adopted');
    const registry = parseWorkspaceRegistry(registryBytes(f.root));
    assert.deepEqual([...registry.agents.keys()].sort(), ['agent_a', 'agent_b']);
    f.lock.release();
  });

  test('migrate_rejects_symlinked_identity', (t) => {
    const f = fixture();
    const dir = addLegacyDir(f.root, 'legacy');
    const outside = join(tempDir(), 'outside-identity.md');
    writeFileSync(outside, 'outside', 'utf8');
    try {
      symlinkSync(outside, join(dir, 'identity.md'), 'file');
    } catch {
      return t.skip('cannot create file links in this environment');
    }
    assert.throws(
      () => migrateAgentWorkspace({ root: f.root, agentId: 'legacy', lock: f.lock }),
      { name: 'IntegrityError' },
    );
    assert.equal(existsSync(join(dir, 'workspace.json')), false);
    assert.equal(existsSync(join(f.root, 'workspace-registry.json')), false);
    f.lock.release();
  });

  test('migrate_rejects_symlinked_memories', (t) => {
    const f = fixture();
    const dir = addLegacyDir(f.root, 'legacy');
    rmSync(join(dir, 'memories'), { recursive: true, force: true });
    const outside = tempDir();
    try {
      symlinkSync(outside, join(dir, 'memories'), 'junction');
    } catch {
      return t.skip('cannot create directory links in this environment');
    }
    assert.throws(
      () => migrateAgentWorkspace({ root: f.root, agentId: 'legacy', lock: f.lock }),
      { name: 'IntegrityError' },
    );
    assert.equal(existsSync(join(dir, 'workspace.json')), false);
    assert.equal(existsSync(join(f.root, 'workspace-registry.json')), false);
    f.lock.release();
  });

  test('migrate_rejects_hardlinked_identity', (t) => {
    const f = fixture();
    const dir = addLegacyDir(f.root, 'legacy');
    const outside = join(tempDir(), 'outside-identity.md');
    writeFileSync(outside, 'outside', 'utf8');
    try {
      linkSync(outside, join(dir, 'identity.md'));
    } catch {
      return t.skip('cannot create hard links in this environment');
    }
    assert.throws(
      () => migrateAgentWorkspace({ root: f.root, agentId: 'legacy', lock: f.lock }),
      { name: 'IntegrityError' },
    );
    assert.equal(existsSync(join(dir, 'workspace.json')), false);
    assert.equal(existsSync(join(f.root, 'workspace-registry.json')), false);
    f.lock.release();
  });

  test('migrate_registry_write_failure_leaves_unregistered_workspace', () => {
    const f = fixture();
    addLegacyDir(f.root, 'legacy');
    __setWorkspaceRegistryWriterForTests(() => {
      throw new Error('injected registry write failure');
    });
    try {
      assert.throws(
        () => migrateAgentWorkspace({ root: f.root, agentId: 'legacy', lock: f.lock }),
        /injected registry write failure/,
      );
      assert.equal(existsSync(join(f.root, 'agents', 'legacy', 'workspace.json')), true);
      assert.equal(existsSync(join(f.root, 'workspace-registry.json')), false);
      assert.throws(
        () => createRootBackup({ root: f.root, outputPath: join(tempDir(), 'backup.zip'), lock: f.lock }),
        { name: 'IntegrityError' },
      );
    } finally {
      __setWorkspaceRegistryWriterForTests(null);
    }
    const adopted = migrateAgentWorkspace({ root: f.root, agentId: 'legacy', lock: f.lock });
    assert.equal(adopted.status, 'adopted');
    assert.equal(
      parseWorkspaceRegistry(registryBytes(f.root)).agents.has('legacy'),
      true,
    );
    f.lock.release();
  });


  test('init_rejects_symlinked_agent_entry', (t) => {
    const f = fixture();
    mkdirSync(join(f.root, 'agents'), { recursive: true });
    const outside = tempDir();
    try {
      symlinkSync(outside, join(f.root, 'agents', 'agent_link'), 'junction');
    } catch {
      return t.skip('cannot create directory links in this environment');
    }
    assert.throws(
      () => initAgentWorkspace({ root: f.root, agentId: 'agent_c', lock: f.lock }),
      (error: unknown) =>
        error instanceof Error && (error.name === 'SecurityError' || error.name === 'IntegrityError'),
    );
    assert.equal(existsSync(join(f.root, 'agents', 'agent_c')), false);
    assert.equal(existsSync(join(f.root, 'workspace-registry.json')), false);
    f.lock.release();
  });

  test('migrate_rejects_symlinked_agent_entry', (t) => {
    const f = fixture();
    addLegacyDir(f.root, 'legacy');
    const outside = tempDir();
    try {
      symlinkSync(outside, join(f.root, 'agents', 'agent_link'), 'junction');
    } catch {
      return t.skip('cannot create directory links in this environment');
    }
    assert.throws(
      () => migrateAgentWorkspace({ root: f.root, agentId: 'legacy', lock: f.lock }),
      (error: unknown) =>
        error instanceof Error && (error.name === 'SecurityError' || error.name === 'IntegrityError'),
    );
    assert.equal(existsSync(join(f.root, 'agents', 'legacy', 'workspace.json')), false);
    assert.equal(existsSync(join(f.root, 'workspace-registry.json')), false);
    f.lock.release();
  });

  test('init_rejects_plain_file_agent_entry', () => {
    const f = fixture();
    mkdirSync(join(f.root, 'agents'), { recursive: true });
    writeFileSync(join(f.root, 'agents', 'agent_file'), 'not a directory', 'utf8');
    assert.throws(
      () => initAgentWorkspace({ root: f.root, agentId: 'agent_c', lock: f.lock }),
      (error: unknown) =>
        error instanceof Error && (error.name === 'SecurityError' || error.name === 'IntegrityError' || error.name === 'ValidationError'),
    );
    assert.equal(existsSync(join(f.root, 'agents', 'agent_c')), false);
    assert.equal(existsSync(join(f.root, 'workspace-registry.json')), false);
    f.lock.release();
  });

  test('migrate_rejects_plain_file_agent_entry', () => {
    const f = fixture();
    addLegacyDir(f.root, 'legacy');
    writeFileSync(join(f.root, 'agents', 'agent_file'), 'not a directory', 'utf8');
    assert.throws(
      () => migrateAgentWorkspace({ root: f.root, agentId: 'legacy', lock: f.lock }),
      (error: unknown) =>
        error instanceof Error && (error.name === 'SecurityError' || error.name === 'IntegrityError' || error.name === 'ValidationError'),
    );
    assert.equal(existsSync(join(f.root, 'agents', 'legacy', 'workspace.json')), false);
    assert.equal(existsSync(join(f.root, 'workspace-registry.json')), false);
    f.lock.release();
  });


  test('adopt_rejects_symlinked_identity', (t) => {
    const f = fixture();
    const dir = addUnregisteredWorkspaceFiles(f.root, 'agent_x');
    const outside = join(tempDir(), 'outside.md');
    writeFileSync(outside, 'outside', 'utf8');
    try {
      symlinkSync(outside, join(dir, 'identity.md'), 'file');
    } catch {
      return t.skip('cannot create file links in this environment');
    }
    assert.throws(
      () => migrateAgentWorkspace({ root: f.root, agentId: 'agent_x', lock: f.lock }),
      { name: 'IntegrityError' },
    );
    assert.equal(existsSync(join(f.root, 'workspace-registry.json')), false);
    f.lock.release();
  });

  test('adopt_rejects_symlinked_current', (t) => {
    const f = fixture();
    const dir = addUnregisteredWorkspaceFiles(f.root, 'agent_x');
    const outside = join(tempDir(), 'outside.md');
    writeFileSync(outside, 'outside', 'utf8');
    try {
      symlinkSync(outside, join(dir, 'current.md'), 'file');
    } catch {
      return t.skip('cannot create file links in this environment');
    }
    assert.throws(
      () => migrateAgentWorkspace({ root: f.root, agentId: 'agent_x', lock: f.lock }),
      { name: 'IntegrityError' },
    );
    assert.equal(existsSync(join(f.root, 'workspace-registry.json')), false);
    f.lock.release();
  });

  test('adopt_rejects_symlinked_memories', (t) => {
    const f = fixture();
    const dir = addUnregisteredWorkspaceFiles(f.root, 'agent_x');
    rmSync(join(dir, 'memories'), { recursive: true, force: true });
    const outside = tempDir();
    try {
      symlinkSync(outside, join(dir, 'memories'), 'junction');
    } catch {
      return t.skip('cannot create directory links in this environment');
    }
    assert.throws(
      () => migrateAgentWorkspace({ root: f.root, agentId: 'agent_x', lock: f.lock }),
      { name: 'IntegrityError' },
    );
    assert.equal(existsSync(join(f.root, 'workspace-registry.json')), false);
    f.lock.release();
  });

  test('adopt_rejects_hardlinked_identity', (t) => {
    const f = fixture();
    const dir = addUnregisteredWorkspaceFiles(f.root, 'agent_x');
    const outside = join(tempDir(), 'outside.md');
    writeFileSync(outside, 'outside', 'utf8');
    try {
      linkSync(outside, join(dir, 'identity.md'));
    } catch {
      return t.skip('cannot create hard links in this environment');
    }
    assert.throws(
      () => migrateAgentWorkspace({ root: f.root, agentId: 'agent_x', lock: f.lock }),
      { name: 'IntegrityError' },
    );
    assert.equal(existsSync(join(f.root, 'workspace-registry.json')), false);
    f.lock.release();
  });

  test('migrate_noop_rejects_unsafe_initialized_workspace', (t) => {
    const f = fixture();
    initAgentWorkspace({ root: f.root, agentId: 'agent_a', lock: f.lock });
    const dir = join(f.root, 'agents', 'agent_a');
    rmSync(join(dir, 'identity.md'), { force: true });
    const outside = join(tempDir(), 'outside.md');
    writeFileSync(outside, 'outside', 'utf8');
    try {
      symlinkSync(outside, join(dir, 'identity.md'), 'file');
    } catch {
      return t.skip('cannot create file links in this environment');
    }
    assert.throws(
      () => migrateAgentWorkspace({ root: f.root, agentId: 'agent_a', lock: f.lock }),
      { name: 'IntegrityError' },
    );
    const registry = parseWorkspaceRegistry(registryBytes(f.root));
    assert.equal(registry.agents.has('agent_a'), true);
    f.lock.release();
  });


  test('migrate_noop_rejects_hardlinked_initialized_workspace', (t) => {
    const f = fixture();
    initAgentWorkspace({ root: f.root, agentId: 'agent_a', lock: f.lock });
    const dir = join(f.root, 'agents', 'agent_a');
    rmSync(join(dir, 'identity.md'), { force: true });
    const outside = join(tempDir(), 'outside.md');
    writeFileSync(outside, 'outside', 'utf8');
    try {
      linkSync(outside, join(dir, 'identity.md'));
    } catch {
      return t.skip('cannot create hard links in this environment');
    }
    assert.throws(
      () => migrateAgentWorkspace({ root: f.root, agentId: 'agent_a', lock: f.lock }),
      { name: 'IntegrityError' },
    );
    assert.equal(parseWorkspaceRegistry(registryBytes(f.root)).agents.has('agent_a'), true);
    f.lock.release();
  });

});

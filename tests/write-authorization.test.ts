import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, describe, test } from 'node:test';
import { LocalMemoryStore } from '../src/storage/local-store.ts';
import {
  LEGACY_MAINTENANCE,
  MemoryService,
} from '../src/core/memory-service.ts';
import { createTrustedSession } from '../src/core/trusted-session.ts';
import { AgentLock } from '../src/core/lock.ts';
import { sha256 } from '../src/core/hash.ts';
import type { LegacyMeta, V1Meta, V2Meta } from '../src/core/memory-types.ts';
import * as publicApi from '../src/index.ts';

const dirs: string[] = [];

function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'acm-auth-'));
  dirs.push(dir);
  return dir;
}

after(() => {
  for (const dir of dirs) rmSync(dir, { recursive: true, force: true });
});

const CREATED = '2026-11-13T00:00:00.000Z';
const BASE = {
  id: 'mem-20261113-000000-aaaaaa',
  agentId: 'agent_a',
  kind: 'event' as const,
  origin: 'experienced' as const,
  contentClass: 'distilled' as const,
  classifiedBy: 'host' as const,
  certainty: 'confirmed' as const,
  sourceRefs: [] as string[],
  status: 'active' as const,
  supersedes: [] as string[],
  sensitivity: 'normal' as const,
  title: 'card',
  eventTime: null,
  recordedAt: CREATED,
  tags: [] as string[],
};

const V2_META: V2Meta = { ...BASE, schemaVersion: 2, personaId: 'main' };
const V1_META: V1Meta = { ...BASE, schemaVersion: 1 };
const LEGACY_META: LegacyMeta = {
  schemaVersion: 0,
  id: BASE.id,
  agentId: BASE.agentId,
  kind: 'experience',
  title: BASE.title,
  sourceId: '',
  eventTime: null,
  recordedAt: CREATED,
  tags: [],
  containsRawConversation: false,
};

function installWorkspace(root: string): void {
  const workspace = `${JSON.stringify(
    {
      format: 'agentmemory-workspace',
      format_version: 1,
      agent_id: 'agent_a',
      display_name: 'agent_a',
      created_at: CREATED,
      template_version: 1,
      main_persona_id: 'main',
      personas: [
        { persona_id: 'main', display_name: 'agent_a', status: 'active', created_at: CREATED },
      ],
    },
    null,
    2,
  )}\n`;
  const bytes = Buffer.from(workspace, 'utf8');
  writeFileSync(join(root, 'agents', 'agent_a', 'workspace.json'), bytes);
  writeFileSync(
    join(root, 'workspace-registry.json'),
    `${JSON.stringify(
      {
        format: 'agentmemory-workspace-registry',
        format_version: 1,
        updated_at: CREATED,
        agents: {
          agent_a: {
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

function readyRoot(): string {
  const root = tempDir();
  const lock = AgentLock.acquire(root);
  new LocalMemoryStore(root, 'agent_a').init();
  installWorkspace(root);
  lock.release();
  return root;
}

function trusted(root: string) {
  return createTrustedSession({
    root,
    agentId: 'agent_a',
    personaId: 'main',
    sessionId: 'session-test',
  });
}

describe('store write authorization and service root lock', () => {
  test('public_local_store_cannot_write_v2_without_authorization', () => {
    const root = tempDir();
    const store = new LocalMemoryStore(root, 'agent_a');
    store.init();
    assert.throws(
      () => (store.write as unknown as (m: V2Meta, b: string) => unknown)(V2_META, 'body'),
      { name: 'SecurityError' },
    );
    assert.equal(existsSync(join(root, 'agents', 'agent_a', 'memories', `${BASE.id}.md`)), false);
  });

  test('public_memory_service_store_cannot_bypass_trusted_session', () => {
    const root = readyRoot();
    const service = new MemoryService({
      root,
      agentId: 'agent_a',
      trustedSession: trusted(root),
    });
    assert.throws(
      () => (service.store.write as unknown as (m: V2Meta, b: string) => unknown)(V2_META, 'body'),
      { name: 'SecurityError' },
    );
    assert.throws(
      () =>
        (service.store.write as unknown as (m: V2Meta, b: string, c: unknown) => unknown)(
          V2_META,
          'body',
          {},
        ),
      { name: 'SecurityError' },
    );
  });

  test('unauthorized_store_write_rejects_all_schema_versions', () => {
    const root = tempDir();
    const store = new LocalMemoryStore(root, 'agent_a');
    store.init();
    for (const meta of [V2_META, V1_META, LEGACY_META]) {
      assert.throws(
        () => (store.write as unknown as (m: typeof meta, b: string) => unknown)(meta, 'body'),
        { name: 'SecurityError' },
      );
    }
    assert.equal(readdirSync(join(root, 'agents', 'agent_a', 'memories')).length, 0);
  });

  test('memory_service_create_requires_root_lock', () => {
    const root = readyRoot();
    const service = new MemoryService({ root, agentId: 'agent_a' });
    assert.throws(
      () => service.create({ contentClass: 'distilled', kind: 'event', title: 'no lock', body: 'b' }),
      { name: 'LockError' },
    );
  });

  test('memory_service_status_update_requires_root_lock', () => {
    const root = readyRoot();
    const lock = AgentLock.acquire(root);
    const service = new MemoryService({
      root,
      agentId: 'agent_a',
      lock,
      trustedSession: trusted(root),
    });
    const record = service.create({
      contentClass: 'distilled',
      kind: 'event',
      title: 'locked card',
      body: 'body',
    });
    lock.release();
    assert.throws(
      () => new MemoryService({ root, agentId: 'agent_a' }).archive(record.meta.id),
      { name: 'LockError' },
    );
  });

  test('memory_service_rejects_lock_for_other_root', () => {
    const rootA = readyRoot();
    const rootB = readyRoot();
    const lock = AgentLock.acquire(rootA);
    try {
      const service = new MemoryService({
        root: rootB,
        agentId: 'agent_a',
        lock,
        trustedSession: trusted(rootB),
      });
      assert.throws(
        () => service.create({ contentClass: 'distilled', kind: 'event', title: 'wrong root', body: 'b' }),
        { name: 'LockError' },
      );
    } finally {
      lock.release();
    }
  });

  test('memory_service_rejects_released_or_replaced_lock', () => {
    const root = readyRoot();
    const released = AgentLock.acquire(root);
    released.release();
    assert.throws(
      () =>
        new MemoryService({
          root,
          agentId: 'agent_a',
          lock: released,
          trustedSession: trusted(root),
        }).create({ contentClass: 'distilled', kind: 'event', title: 'released', body: 'b' }),
      { name: 'LockError' },
    );

    const replaced = AgentLock.acquire(root);
    const lockPath = replaced.path;
    rmSync(lockPath);
    writeFileSync(lockPath, '{"replaced":true}', 'utf8');
    assert.throws(
      () =>
        new MemoryService({
          root,
          agentId: 'agent_a',
          lock: replaced,
          trustedSession: trusted(root),
        }).create({ contentClass: 'distilled', kind: 'event', title: 'replaced', body: 'b' }),
      { name: 'LockError' },
    );
    replaced.release();
  });

  test('memory_service_writes_with_valid_root_lock', () => {
    const root = readyRoot();
    const lock = AgentLock.acquire(root);
    try {
      const service = new MemoryService({
        root,
        agentId: 'agent_a',
        lock,
        trustedSession: trusted(root),
      });
      const record = service.create({
        contentClass: 'distilled',
        kind: 'event',
        title: 'valid lock',
        body: 'body',
      });
      assert.equal(record.meta.schemaVersion, 2);
    } finally {
      lock.release();
    }
  });

  test('v1_maintenance_write_also_requires_root_lock', () => {
    const root = readyRoot();
    assert.throws(
      () =>
        new MemoryService({
          root,
          agentId: 'agent_a',
          [LEGACY_MAINTENANCE]: true,
        }).create({ contentClass: 'distilled', kind: 'event', title: 'v1 no lock', body: 'b' }),
      { name: 'LockError' },
    );
    const lock = AgentLock.acquire(root);
    try {
      const record = new MemoryService({
        root,
        agentId: 'agent_a',
        lock,
        [LEGACY_MAINTENANCE]: true,
      }).create({ contentClass: 'distilled', kind: 'event', title: 'v1 locked', body: 'b' });
      assert.equal(record.meta.schemaVersion, 1);
    } finally {
      lock.release();
    }
  });
  test('assert_held_rejects_same_inode_different_nonce', () => {
    const root = tempDir();
    const lock = AgentLock.acquire(root);
    writeFileSync(lock.path, JSON.stringify({ ...lock.info, nonce: 'deadbeefdeadbeef' }) + '\n', 'utf8');
    assert.throws(() => lock.assertHeldFor(root), { name: 'LockError' });
    lock.release();
  });

  test('release_preserves_same_inode_replacement_lock', () => {
    const root = tempDir();
    const lock = AgentLock.acquire(root);
    const replacement = JSON.stringify({ ...lock.info, nonce: 'deadbeefdeadbeef' }) + '\n';
    writeFileSync(lock.path, replacement, 'utf8');
    assert.equal(lock.release(), false);
    assert.equal(readFileSync(lock.path, 'utf8'), replacement);
  });

  test('memory_service_rejects_replaced_lock_even_if_inode_reused', () => {
    const root = readyRoot();
    const lock = AgentLock.acquire(root);
    const replacement = JSON.stringify({ ...lock.info, nonce: 'deadbeefdeadbeef' }) + '\n';
    writeFileSync(lock.path, replacement, 'utf8');
    assert.throws(
      () =>
        new MemoryService({
          root,
          agentId: 'agent_a',
          lock,
          trustedSession: trusted(root),
        }).create({ contentClass: 'distilled', kind: 'event', title: 'replaced', body: 'b' }),
      { name: 'LockError' },
    );
    assert.equal(readFileSync(lock.path, 'utf8'), replacement);
  });

  test('public_api_cannot_retrieve_store_write_capability', async () => {
    const pkg = JSON.parse(
      readFileSync(join(process.cwd(), 'package.json'), 'utf8'),
    ) as { exports?: Record<string, string> };
    assert.deepEqual(Object.keys(pkg.exports ?? {}), ['.']);
    await assert.rejects(
      import('agent-continuous-memory/src/storage/write-authorization.ts' as string),
      (error: unknown) =>
        error instanceof Error &&
        /not exported|not defined by|ERR_PACKAGE_PATH_NOT_EXPORTED|Cannot find|ERR_MODULE_NOT_FOUND/.test(error.message),
    );
  });

  test('deep_internal_writer_is_not_a_supported_package_entry', () => {
    const pkg = JSON.parse(
      readFileSync(join(process.cwd(), 'package.json'), 'utf8'),
    ) as { exports?: Record<string, string> };
    assert.equal(pkg.exports?.['.'], './src/index.ts');
    assert.equal(Object.keys(pkg.exports ?? {}).length, 1);
  });

  test('production_api_does_not_expose_test_skip_write_lock', () => {
    assert.equal('TEST_SKIP_WRITE_LOCK' in publicApi, false);
    const source = readFileSync(
      join(process.cwd(), 'src', 'core', 'memory-service.ts'),
      'utf8',
    );
    assert.doesNotMatch(source, /TEST_SKIP_WRITE_LOCK/);
  });

  test('legacy_maintenance_cannot_bypass_tty_and_root_lock', () => {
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
        '--legacy-maintenance',
      ],
      { encoding: 'utf8', env: { ...process.env, AGENT_MEMORY_ROOT: root } },
    );
    assert.equal(result.status, 1);
    assert.match(String(result.stderr), /SECURITY|TTY/);
    assert.throws(
      () =>
        new MemoryService({
          root,
          agentId: 'agent_a',
          [LEGACY_MAINTENANCE]: true,
        }).create({ contentClass: 'distilled', kind: 'event', title: 'no lock', body: 'b' }),
      { name: 'LockError' },
    );
  });

  test('authorized_memory_service_still_writes_v2', () => {
    const root = readyRoot();
    const lock = AgentLock.acquire(root);
    try {
      const record = new MemoryService({
        root,
        agentId: 'agent_a',
        lock,
        trustedSession: trusted(root),
      }).create({ contentClass: 'distilled', kind: 'event', title: 'authorized', body: 'b' });
      assert.equal(record.meta.schemaVersion, 2);
    } finally {
      lock.release();
    }
  });

});
  test('public_api_does_not_export_ensure_index', () => {
    assert.equal('ensureIndex' in publicApi, false);
  });

  test('public_api_does_not_export_rebuild_index', () => {
    assert.equal('rebuildIndex' in publicApi, false);
  });

  test('public_api_does_not_export_persisting_search_store', () => {
    assert.equal('searchStore' in publicApi, false);
  });


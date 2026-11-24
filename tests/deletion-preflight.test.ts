import assert from 'node:assert/strict';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, describe, test } from 'node:test';
import { testService } from '../support/service-fixture.ts';
import { collectPendingTxids } from '../src/storage/deletion-v2.ts';
import { stageDeletion } from '../src/storage/deletion.ts';
import { migrateJournalV1 } from '../src/storage/deletion-journal-migrate.ts';
import { AgentLock } from '../src/core/lock.ts';
import { createHash } from 'node:crypto';
import { writeDeletionMarker } from '../src/storage/deletion-marker.ts';

const dirs: string[] = [];
function temp(): string {
  const dir = mkdtempSync(join(tmpdir(), 'acm-preflight-'));
  dirs.push(dir);
  return dir;
}
after(() => {
  for (const dir of dirs) rmSync(dir, { recursive: true, force: true });
});

function registry(agents: string[]): string {
  const entries: Record<string, unknown> = {};
  for (const agent of agents) {
    entries[agent] = {
      workspace_sha256: '0'.repeat(64),
      initialized_at: '2026-11-16T00:00:00.000Z',
      template_version: 1,
    };
  }
  return JSON.stringify({
    format: 'agentmemory-workspace-registry',
    format_version: 1,
    updated_at: '2026-11-16T00:00:00.000Z',
    agents: entries,
  });
}

describe('delete preflight trust boundaries', () => {
  test('existing Index v2 high-water conflict aborts before any file changes', () => {
    const root = temp();
    const service = testService({ root, agentId: 'agent_a' });
    service.init();
    const card = service.create({ contentClass: 'distilled', kind: 'event', title: 'x', body: 'x' });
    const indexPath = join(root, 'agents', 'agent_a', 'index.json');
    const raw = JSON.parse(readFileSync(indexPath, 'utf8'));
    raw.deletion_commit_seq = 99;
    raw.last_committed_transaction_id = 'del-abc-12345678';
    writeFileSync(indexPath, JSON.stringify(raw));
    const indexBefore = readFileSync(indexPath);
    const cardBefore = readFileSync(card.filePath);
    const q = join(root, 'agents', 'agent_a', 'quarantine');
    const j = join(root, 'agents', 'agent_a', 'deletion-journal.json');
    const m = join(root, 'agents', 'agent_a', 'deletion-active.json');

    assert.throws(() => service.remove(card.meta.id), { code: 'INTEGRITY' });

    assert.deepEqual(readFileSync(indexPath), indexBefore);
    assert.deepEqual(readFileSync(card.filePath), cardBefore);
    assert.equal(existsSync(j), false);
    assert.equal(existsSync(m), false);
    assert.ok(!existsSync(q) || readdirSync(q).length === 0);
  });

  test('quarantine symlink is rejected and never followed', (t) => {
    const root = temp();
    const outside = temp();
    const a = testService({ root, agentId: 'agent_a' });
    a.init();
    const b = testService({ root, agentId: 'agent_b' });
    b.init();
    const q = join(root, 'agents', 'agent_b', 'quarantine');
    mkdirSync(q, { recursive: true });
    writeFileSync(join(outside, 'mem-20261116-000000-aaaaaa.del-other-12345678.md'), 'x');
    try {
      symlinkSync(outside, join(root, 'agents', 'agent_b', 'quarantine-link'), 'dir');
      rmSync(q, { recursive: true, force: true });
      symlinkSync(outside, q, 'dir');
    } catch {
      return t.skip('cannot create directory symlink here');
    }
    assert.throws(() => collectPendingTxids(a.store), { name: 'SecurityError' });
  });

  test('malformed quarantine entry is fail-closed', () => {
    const root = temp();
    const a = testService({ root, agentId: 'agent_a' });
    a.init();
    const b = testService({ root, agentId: 'agent_b' });
    b.init();
    mkdirSync(join(root, 'agents', 'agent_b', 'quarantine'), { recursive: true });
    writeFileSync(join(root, 'agents', 'agent_b', 'quarantine', 'junk.md'), 'x');
    assert.throws(() => collectPendingTxids(a.store), { name: 'IntegrityError' });
  });

  test('registry/agents set mismatch is fail-closed', () => {
    const root = temp();
    const a = testService({ root, agentId: 'agent_a' });
    a.init();
    const b = testService({ root, agentId: 'agent_b' });
    b.init();
    writeFileSync(join(root, 'workspace-registry.json'), registry(['agent_a']));
    assert.throws(() => collectPendingTxids(a.store), { name: 'IntegrityError' });
  });

  test('migration refuses to overwrite an existing marker', () => {
    const root = temp();
    const service = testService({ root, agentId: 'agent_a' });
    service.init();
    const card = service.create({ contentClass: 'distilled', kind: 'event', title: 'x', body: 'x' });
    stageDeletion(service.store, card.meta.id);
    const markerPath = join(root, 'agents', 'agent_a', 'deletion-active.json');
    writeDeletionMarker(service.store, markerPath, {
      format: 'agentmemory-deletion-active',
      format_version: 1,
      agent_id: 'agent_a',
      txid: 'del-orphan-12345678',
      phase: 'prepared',
      nonce: 'aaaaaaaaaaaaaaaa',
      updated_at: '2026-11-16T00:00:00.000Z',
    });
    const j = join(root, 'agents', 'agent_a', 'deletion-journal.json');
    const beforeJ = readFileSync(j);
    const beforeM = readFileSync(markerPath);
    const lock = AgentLock.acquire(root);
    try {
      assert.throws(() => migrateJournalV1(service.store), { code: 'RECOVERY_INCOMPLETE' });
    } finally {
      lock.release();
    }
    assert.deepEqual(readFileSync(j), beforeJ);
    assert.deepEqual(readFileSync(markerPath), beforeM);
  });

  test('migration refuses to rebuild over a corrupt Index v2', () => {
    const root = temp();
    const service = testService({ root, agentId: 'agent_a' });
    service.init();
    const card = service.create({ contentClass: 'distilled', kind: 'event', title: 'x', body: 'x' });
    stageDeletion(service.store, card.meta.id);
    const indexPath = join(root, 'agents', 'agent_a', 'index.json');
    writeFileSync(indexPath, '{"version":2,"agentId":"agent_a"}');
    const before = readFileSync(indexPath);
    const lock = AgentLock.acquire(root);
    try {
      assert.throws(() => migrateJournalV1(service.store), { code: 'INTEGRITY' });
      assert.deepEqual(readFileSync(indexPath), before);
    } finally {
      lock.release();
    }
  });

  test('registry absent with any Workspace file is blocked', () => {
    const root = temp();
    const a = testService({ root, agentId: 'agent_a' });
    a.init();
    writeFileSync(join(root, 'agents', 'agent_a', 'workspace.json'), '{}');
    assert.throws(() => collectPendingTxids(a.store), { name: 'IntegrityError' });
  });

  test('unregistered legacy Agent without Workspace is legal when registry exists', () => {
    const root = temp();
    const a = testService({ root, agentId: 'agent_a' });
    a.init();
    const b = testService({ root, agentId: 'agent_b' });
    b.init();
    const workspace = {
      format: 'agentmemory-workspace',
      format_version: 1,
      agent_id: 'agent_a',
      display_name: 'agent_a',
      created_at: '2026-11-16T00:00:00.000Z',
      template_version: 1,
      main_persona_id: 'main',
      personas: [
        { persona_id: 'main', display_name: 'agent_a', status: 'active', created_at: '2026-11-16T00:00:00.000Z' },
      ],
    };
    const bytes = Buffer.from(JSON.stringify(workspace) + '\n');
    writeFileSync(join(root, 'agents', 'agent_a', 'workspace.json'), bytes);
    writeFileSync(join(root, 'workspace-registry.json'), JSON.stringify({
      format: 'agentmemory-workspace-registry',
      format_version: 1,
      updated_at: '2026-11-16T00:00:00.000Z',
      agents: {
        agent_a: {
          workspace_sha256: createHash('sha256').update(bytes).digest('hex'),
          initialized_at: '2026-11-16T00:00:00.000Z',
          template_version: 1,
        },
      },
    }));
    assert.doesNotThrow(() => collectPendingTxids(a.store));
  });

  test('registry declares Agents but agents directory is missing', () => {
    const root = temp();
    const a = testService({ root, agentId: 'agent_a' });
    a.init();
    writeFileSync(join(root, 'workspace-registry.json'), registry(['agent_a']));
    rmSync(join(root, 'agents'), { recursive: true, force: true });
    assert.throws(() => collectPendingTxids(a.store), { name: 'IntegrityError' });
  });
});

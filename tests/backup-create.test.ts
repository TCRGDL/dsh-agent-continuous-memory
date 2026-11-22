import assert from 'node:assert/strict';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, describe, test } from 'node:test';
import { MemoryService } from '../src/core/memory-service.ts';
import { testService } from '../support/service-fixture.ts';
import { AgentLock } from '../src/core/lock.ts';
import { setPolicyFlag } from '../src/core/access-policy.ts';
import { createRootBackup } from '../src/backup/create.ts';
import { readStoredZip } from '../src/backup/archive.ts';
import { verifyArchive } from '../src/backup/verify.ts';
import { stageDeletion } from '../src/storage/deletion.ts';
import { sha256 } from '../src/core/hash.ts';

const dirs: string[] = [];

function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'acm-backup-'));
  dirs.push(dir);
  return dir;
}

function tryLink(target: string, path: string, kind: 'dir' | 'file'): boolean {
  try {
    symlinkSync(target, path, kind === 'dir' ? 'junction' : 'file');
    return true;
  } catch {
    return false;
  }
}

after(() => {
  for (const dir of dirs) rmSync(dir, { recursive: true, force: true });
});

interface Fixture {
  root: string;
  lock: AgentLock;
  service: MemoryService;
  output: string;
}

function fixture(agentId = 'agent_a'): Fixture {
  const root = tempDir();
  const lock = AgentLock.acquire(root, { command: 'backup create' });
  const service = testService({ root, agentId, lock });
  service.init();
  return { root, lock, service, output: join(tempDir(), 'backup.zip') };
}

function entriesOf(path: string) {
  const archive = readStoredZip(readFileSync(path));
  return new Map(archive.entries.map((entry) => [entry.name, entry.data]));
}

function writeLegacyCard(fixture: Fixture, id: string, kind = 'experience'): string {
  const file = join(fixture.service.store.memoriesDirPath(), `${id}.md`);
  const text = [
    '---',
    `id: "${id}"`,
    'agent_id: "agent_a"',
    `kind: "${kind}"`,
    'title: "legacy"',
    'source_id: "conv-1"',
    'event_time: null',
    'recorded_at: "2026-01-01T00:00:00.000Z"',
    'tags: []',
    'contains_raw_conversation: false',
    '---',
    '',
    'legacy body',
    '',
  ].join('\n');
  writeFileSync(file, text, 'utf8');
  return file;
}

describe('root backup creator', () => {
  test('backup_includes_all_agents_in_root', () => {
    const f = fixture();
    const other = testService({ root: f.root, agentId: 'agent_b', lock: f.lock });
    other.init();
    f.service.create({ contentClass: 'distilled', kind: 'event', title: 'a card', body: 'a' });
    other.create({ contentClass: 'distilled', kind: 'event', title: 'b card', body: 'b' });

    const manifest = createRootBackup({ root: f.root, outputPath: f.output, lock: f.lock, formatVersion: 2 });
    assert.deepEqual(manifest.agents.map((agent) => agent.agent_id), ['agent_a', 'agent_b']);
    const entries = entriesOf(f.output);
    assert.equal(entries.has('snapshot/agents/agent_a/memories/mem-1.md'), false);
    assert.equal(
      [...entries.keys()].filter((name) => name.startsWith('snapshot/agents/agent_a/memories/')).length,
      1,
    );
    assert.equal(
      [...entries.keys()].filter((name) => name.startsWith('snapshot/agents/agent_b/memories/')).length,
      1,
    );
  });

  test('backup_includes_active_superseded_and_archived_cards', () => {
    const f = fixture();
    const active = f.service.create({ contentClass: 'distilled', kind: 'event', title: 'active', body: 'a' });
    const superseded = f.service.create({
      contentClass: 'distilled',
      kind: 'event',
      title: 'superseded',
      body: 's',
      status: 'superseded',
    });
    const archived = f.service.create({ contentClass: 'distilled', kind: 'event', title: 'archived', body: 'x' });
    f.service.archive(archived.meta.id);

    const manifest = createRootBackup({ root: f.root, outputPath: f.output, lock: f.lock, formatVersion: 2 });
    assert.equal(manifest.agents[0]!.memory_count, 3);
    const entries = entriesOf(f.output);
    for (const card of [active, superseded, archived]) {
      assert.equal(entries.has(`snapshot/agents/agent_a/memories/${card.meta.id}.md`), true);
    }
  });

  test('backup_preserves_legacy_card_bytes', () => {
    const f = fixture();
    const file = writeLegacyCard(f, 'mem-20260101-000001-aaaaaa');
    const original = readFileSync(file);

    const manifest = createRootBackup({ root: f.root, outputPath: f.output, lock: f.lock, formatVersion: 2 });
    assert.equal(manifest.agents[0]!.legacy_count, 1);
    const entry = entriesOf(f.output).get('snapshot/agents/agent_a/memories/mem-20260101-000001-aaaaaa.md');
    assert.ok(entry);
    assert.ok(entry.equals(original), 'legacy bytes must be copied verbatim');
  });

  test('backup_preserves_v1_card_bytes', () => {
    const f = fixture();
    const card = f.service.create({ contentClass: 'distilled', kind: 'event', title: 'v1', body: 'body' });
    const original = readFileSync(card.filePath);

    const manifest = createRootBackup({ root: f.root, outputPath: f.output, lock: f.lock, formatVersion: 2 });
    assert.equal(manifest.agents[0]!.v1_count, 1);
    const entry = entriesOf(f.output).get(`snapshot/agents/agent_a/memories/${card.meta.id}.md`);
    assert.ok(entry?.equals(original));
  });

  test('backup_includes_policy_snapshot_but_marks_restore_opt_in', () => {
    const f = fixture();
    setPolicyFlag(f.root, 'allowCloudContext', true);
    const manifest = createRootBackup({ root: f.root, outputPath: f.output, lock: f.lock, formatVersion: 2 });

    assert.equal(manifest.policy.included, true);
    assert.equal(manifest.policy.restore_requires_explicit_opt_in, true);
    const entry = entriesOf(f.output).get('snapshot/policy/policy.json');
    assert.ok(entry?.equals(readFileSync(join(f.root, 'policy', 'policy.json'))));
  });

  test('backup_omits_indexes_and_runtime_lock', () => {
    const f = fixture();
    f.service.create({ contentClass: 'distilled', kind: 'event', title: 'card', body: 'b' });

    createRootBackup({ root: f.root, outputPath: f.output, lock: f.lock, formatVersion: 2 });
    const names = [...entriesOf(f.output).keys()];
    assert.equal(names.some((name) => name.endsWith('index.json')), false);
    assert.equal(names.some((name) => name.endsWith('.lock')), false);
  });

  test('backup_requires_matching_active_root_lock', () => {
    const f = fixture();
    const otherRoot = tempDir();
    const otherLock = AgentLock.acquire(otherRoot);

    assert.throws(
      () => createRootBackup({ root: f.root, outputPath: f.output, lock: otherLock }),
      { name: 'LockError' },
    );

    f.lock.release();
    assert.throws(
      () => createRootBackup({ root: f.root, outputPath: f.output, lock: f.lock, formatVersion: 2 }),
      { name: 'LockError' },
    );
  });

  test('backup_rejects_pending_deletion', () => {
    const f = fixture();
    const card = f.service.create({ contentClass: 'distilled', kind: 'event', title: 'doomed', body: 'b' });
    stageDeletion(f.service.store, card.meta.id);

    assert.throws(
      () => createRootBackup({ root: f.root, outputPath: f.output, lock: f.lock, formatVersion: 2 }),
      { name: 'IntegrityError' },
    );
  });

  test('backup_rejects_unresolved_journal', () => {
    const f = fixture();
    f.service.create({ contentClass: 'distilled', kind: 'event', title: 'card', body: 'b' });
    writeFileSync(join(f.service.store.agentDirPath(), 'deletion-journal.json'), '{not json', 'utf8');

    assert.throws(
      () => createRootBackup({ root: f.root, outputPath: f.output, lock: f.lock, formatVersion: 2 }),
      { name: 'JournalCorruptError' },
    );
  });

  test('backup_rejects_nonempty_quarantine', () => {
    const f = fixture();
    f.service.create({ contentClass: 'distilled', kind: 'event', title: 'card', body: 'b' });
    const quarantine = f.service.store.quarantineDirPath(true);
    assert.ok(quarantine);
    writeFileSync(join(quarantine, 'orphan.md'), 'orphan', 'utf8');

    assert.throws(
      () => createRootBackup({ root: f.root, outputPath: f.output, lock: f.lock, formatVersion: 2 }),
      { name: 'IntegrityError' },
    );
  });

  test('backup_rejects_data_scan_issues', () => {
    const f = fixture();
    writeFileSync(
      join(f.service.store.memoriesDirPath(), 'mem-20260101-000003-cccccc.md'),
      'no front matter',
      'utf8',
    );

    assert.throws(
      () => createRootBackup({ root: f.root, outputPath: f.output, lock: f.lock, formatVersion: 2 }),
      { name: 'IntegrityError' },
    );
  });

  test('backup_rejects_unknown_authoritative_root_entry', () => {
    const f = fixture();
    mkdirSync(join(f.root, 'unknown-authoritative'), { recursive: true });

    assert.throws(
      () => createRootBackup({ root: f.root, outputPath: f.output, lock: f.lock, formatVersion: 2 }),
      { name: 'ValidationError' },
    );
  });

  test('backup_refuses_existing_output', () => {
    const f = fixture();
    writeFileSync(f.output, 'existing', 'utf8');

    assert.throws(
      () => createRootBackup({ root: f.root, outputPath: f.output, lock: f.lock, formatVersion: 2 }),
      { name: 'ValidationError' },
    );
    assert.equal(readFileSync(f.output, 'utf8'), 'existing');
  });

  test('backup_refuses_output_inside_agents', () => {
    const f = fixture();
    assert.throws(
      () =>
        createRootBackup({
          root: f.root,
          outputPath: join(f.root, 'agents', 'inside.zip'),
          lock: f.lock,
        }),
      { name: 'ValidationError' },
    );
  });

  test('backup_manifest_matches_all_payload_bytes_and_sha256', () => {
    const f = fixture();
    f.service.create({ contentClass: 'distilled', kind: 'event', title: 'one', body: '1' });
    writeLegacyCard(f, 'mem-20260101-000002-bbbbbb');

    const manifest = createRootBackup({ root: f.root, outputPath: f.output, lock: f.lock, formatVersion: 2 });
    const entries = entriesOf(f.output);
    for (const file of manifest.files) {
      const data = entries.get(file.path);
      assert.ok(data, file.path);
      assert.equal(data.length, file.bytes, file.path);
      assert.equal(sha256(data), file.sha256, file.path);
    }
    assert.equal(manifest.deletion_ledger.status, 'unavailable_in_1a');
    assert.equal(manifest.deletion_ledger.complete, false);
    const tombstones = entries.get('snapshot/tombstones.jsonl');
    assert.equal(tombstones?.length, 0);

    const report = verifyArchive(readFileSync(f.output), 'agentmemory-backup');
    assert.equal(report.valid, true, report.errors.join('; '));
  });

  test('backup_supports_zero_memory_agent_and_empty_root', () => {
    const f = fixture();
    const emptyAgent = testService({ root: f.root, agentId: 'agent_b', lock: f.lock });
    emptyAgent.init();

    const manifest = createRootBackup({ root: f.root, outputPath: f.output, lock: f.lock, formatVersion: 2 });
    assert.equal(manifest.agents.find((agent) => agent.agent_id === 'agent_b')?.memory_count, 0);
    assert.equal(verifyArchive(readFileSync(f.output), 'agentmemory-backup').valid, true);

    const emptyRoot = tempDir();
    const emptyLock = AgentLock.acquire(emptyRoot);
    const emptyOutput = join(tempDir(), 'empty.zip');
    const emptyManifest = createRootBackup({ root: emptyRoot, outputPath: emptyOutput, lock: emptyLock });
    assert.deepEqual(emptyManifest.agents, []);
    assert.equal(verifyArchive(readFileSync(emptyOutput), 'agentmemory-backup').valid, true);
  });

  test('backup_rejects_symlinked_policy_directory', (t) => {
    const f = fixture();
    const outside = tempDir();
    writeFileSync(join(outside, 'policy.json'), '{"allowCloudContext":true}', 'utf8');
    if (!tryLink(outside, join(f.root, 'policy'), 'dir')) return t.skip('cannot create directory links');

    assert.throws(
      () => createRootBackup({ root: f.root, outputPath: f.output, lock: f.lock, formatVersion: 2 }),
      { name: 'SecurityError' },
    );
  });

  test('backup_rejects_unknown_policy_entry', () => {
    const f = fixture();
    mkdirSync(join(f.root, 'policy'), { recursive: true });
    writeFileSync(join(f.root, 'policy', 'policy.json'), '{"allowCloudContext":true}', 'utf8');
    writeFileSync(join(f.root, 'policy', 'unexpected.json'), '{}', 'utf8');

    assert.throws(
      () => createRootBackup({ root: f.root, outputPath: f.output, lock: f.lock, formatVersion: 2 }),
      { name: 'ValidationError' },
    );
  });

  test('backup_rejects_linked_policy_file', (t) => {
    const f = fixture();
    mkdirSync(join(f.root, 'policy'), { recursive: true });
    const outside = join(tempDir(), 'policy.json');
    writeFileSync(outside, '{"allowCloudContext":true}', 'utf8');
    if (!tryLink(outside, join(f.root, 'policy', 'policy.json'), 'file')) {
      return t.skip('cannot create file links');
    }

    assert.throws(
      () => createRootBackup({ root: f.root, outputPath: f.output, lock: f.lock, formatVersion: 2 }),
      { name: 'UntrustedFileError' },
    );
  });

  test('backup_rejects_unknown_memory_file', () => {
    const f = fixture();
    f.service.create({ contentClass: 'distilled', kind: 'event', title: 'card', body: 'b' });
    writeFileSync(join(f.service.store.memoriesDirPath(), 'notes.txt'), 'extra', 'utf8');

    assert.throws(
      () => createRootBackup({ root: f.root, outputPath: f.output, lock: f.lock, formatVersion: 2 }),
      { name: 'ValidationError' },
    );
  });

  test('backup_rejects_unknown_memory_directory', () => {
    const f = fixture();
    f.service.create({ contentClass: 'distilled', kind: 'event', title: 'card', body: 'b' });
    mkdirSync(join(f.service.store.memoriesDirPath(), 'attachments'), { recursive: true });

    assert.throws(
      () => createRootBackup({ root: f.root, outputPath: f.output, lock: f.lock, formatVersion: 2 }),
      { name: 'ValidationError' },
    );
  });

  test('backup_does_not_create_missing_memories_directory', () => {
    const root = tempDir();
    const lock = AgentLock.acquire(root);
    const agentPath = join(root, 'agents', 'agent_a');
    mkdirSync(agentPath, { recursive: true });
    writeFileSync(join(agentPath, 'identity.md'), 'identity', 'utf8');
    const output = join(tempDir(), 'zero.zip');

    assert.equal(existsSync(join(agentPath, 'memories')), false);
    assert.equal(existsSync(join(agentPath, 'quarantine')), false);

    const manifest = createRootBackup({ root, outputPath: output, lock, formatVersion: 2 });
    assert.equal(manifest.agents[0]!.memory_count, 0);
    assert.equal(existsSync(join(agentPath, 'memories')), false, 'backup must not create memories/');
    assert.equal(existsSync(join(agentPath, 'quarantine')), false, 'backup must not create quarantine/');
  });

});

import assert from 'node:assert/strict';
import {
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, describe, test } from 'node:test';
import { MemoryService } from '../src/core/memory-service.ts';
import { testService } from '../support/service-fixture.ts';
import { AgentLock } from '../src/core/lock.ts';
import { setPolicyFlag } from '../src/core/access-policy.ts';
import { __setExportLockProbeForTests, createAgentExport } from '../src/backup/export.ts';
import { readStoredZip } from '../src/backup/archive.ts';
import { verifyArchive } from '../src/backup/verify.ts';
import { stageDeletion } from '../src/storage/deletion.ts';
import { sha256 } from '../src/core/hash.ts';
import type { LockStatus } from '../src/core/lock.ts';

const dirs: string[] = [];

function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'acm-export-'));
  dirs.push(dir);
  return dir;
}

after(() => {
  for (const dir of dirs) rmSync(dir, { recursive: true, force: true });
});

interface Fixture {
  root: string;
  service: MemoryService;
  output: string;
}

function fixture(agentId = 'agent_a'): Fixture {
  const root = tempDir();
  const service = testService({ root, agentId });
  service.init();
  return { root, service, output: join(tempDir(), 'export.zip') };
}

function entriesOf(path: string): Map<string, Buffer> {
  const archive = readStoredZip(readFileSync(path));
  return new Map(archive.entries.map((entry) => [entry.name, entry.data]));
}

function jsonl(f: Fixture): Array<Record<string, unknown>> {
  const data = entriesOf(f.output).get('memories.jsonl');
  assert.ok(data);
  const text = data.toString('utf8');
  if (text === '') return [];
  return text
    .split('\n')
    .filter((line) => line !== '')
    .map((line) => JSON.parse(line) as Record<string, unknown>);
}

function manifestOf(f: Fixture): Record<string, unknown> {
  const data = entriesOf(f.output).get('manifest.json');
  assert.ok(data);
  return JSON.parse(data.toString('utf8')) as Record<string, unknown>;
}

function writeLegacyCard(f: Fixture, id: string, kind = 'experience'): void {
  writeFileSync(
    join(f.service.store.memoriesDirPath(), `${id}.md`),
    [
      '---',
      `id: "${id}"`,
      'agent_id: "agent_a"',
      `kind: "${kind}"`,
      'title: "legacy title"',
      'source_id: "conv-legacy"',
      'event_time: null',
      'recorded_at: "2026-01-01T00:00:00.000Z"',
      'tags: ["old"]',
      'contains_raw_conversation: false',
      '---',
      '',
      'legacy body',
      '',
    ].join('\n'),
    'utf8',
  );
}

function readdirSnapshot(dir: string): Array<[string, string]> {
  return readdirSync(dir)
    .sort()
    .map((name) => {
      const path = join(dir, name);
      const stat = lstatSync(path);
      return [name, stat.isFile() ? sha256(readFileSync(path)) : 'dir'] as [string, string];
    });
}

describe('agent export creator', () => {
  test('export_is_scoped_to_one_agent', () => {
    const f = fixture();
    const other = testService({ root: f.root, agentId: 'agent_b' });
    other.init();
    f.service.create({ contentClass: 'distilled', kind: 'event', title: 'a', body: 'a' });
    other.create({ contentClass: 'distilled', kind: 'event', title: 'b', body: 'b' });

    const manifest = createAgentExport({ root: f.root, agentId: 'agent_a', outputPath: f.output, formatVersion: 2 });
    assert.equal(manifest.source_agent_id, 'agent_a');
    const records = jsonl(f);
    assert.equal(records.length, 1);
    assert.equal(records[0]!['agent_id'], 'agent_a');
    assert.equal(records[0]!['body'], 'a');
  });

  test('export_includes_archived_and_superseded_cards', () => {
    const f = fixture();
    f.service.create({ contentClass: 'distilled', kind: 'event', title: 'active', body: '1' });
    f.service.create({
      contentClass: 'distilled',
      kind: 'event',
      title: 'superseded',
      body: '2',
      status: 'superseded',
    });
    const archived = f.service.create({ contentClass: 'distilled', kind: 'event', title: 'archived', body: '3' });
    f.service.archive(archived.meta.id);

    const manifest = createAgentExport({ root: f.root, agentId: 'agent_a', outputPath: f.output, formatVersion: 2 });
    assert.equal(manifest.memory_count, 3);
    assert.deepEqual(manifest.status_counts, { active: 1, superseded: 1, archived: 1 });
    assert.equal(jsonl(f).length, 3);
  });

  test('export_preserves_legacy_metadata_without_legacy_projection', () => {
    const f = fixture();
    writeLegacyCard(f, 'mem-20260101-000001-aaaaaa');

    createAgentExport({ root: f.root, agentId: 'agent_a', outputPath: f.output, formatVersion: 2 });
    const records = jsonl(f);
    assert.equal(records.length, 1);
    const record = records[0]!;
    assert.equal(record['record_format'], 'legacy');
    const meta = record['meta'] as Record<string, unknown>;
    assert.equal(meta['schemaVersion'], 0);
    assert.equal(meta['kind'], 'experience');
    assert.equal(meta['sourceId'], 'conv-legacy');
    assert.equal(meta['containsRawConversation'], false);
    assert.equal('legacy_kind' in meta, false, 'no projection tag may be exported');
    assert.equal('classified_by' in meta, false, 'no projection fields may be exported');
    assert.match(String(record['source_record_sha256']), /^[0-9a-f]{64}$/);
  });

  test('export_preserves_v1_metadata_and_body', () => {
    const f = fixture();
    const card = f.service.create({
      contentClass: 'distilled',
      kind: 'lesson',
      title: 'v1 title',
      body: 'line one\nline two',
      sourceRefs: ['r1', 'r2'],
      origin: 'learned',
      certainty: 'inferred',
      classifiedBy: 'user_explicit',
      sensitivity: 'sensitive',
      tags: ['t1'],
    });

    createAgentExport({ root: f.root, agentId: 'agent_a', outputPath: f.output, formatVersion: 2 });
    const record = jsonl(f)[0]!;
    assert.equal(record['id'], card.meta.id);
    assert.equal(record['record_format'], 'v1');
    assert.equal(record['body'], 'line one\nline two');
    const meta = record['meta'] as Record<string, unknown>;
    assert.equal(meta['schemaVersion'], 1);
    assert.deepEqual(meta['sourceRefs'], ['r1', 'r2']);
    assert.equal(meta['classifiedBy'], 'user_explicit');
    assert.equal(meta['sensitivity'], 'sensitive');
    assert.equal(record['source_record_sha256'], card.digest);
  });

  test('export_does_not_export_policy_index_or_lock', () => {
    const f = fixture();
    setPolicyFlag(f.root, 'allowCloudContext', true);
    f.service.create({ contentClass: 'distilled', kind: 'event', title: 'card', body: 'b' });

    createAgentExport({ root: f.root, agentId: 'agent_a', outputPath: f.output, formatVersion: 2 });
    assert.deepEqual(
      [...entriesOf(f.output).keys()].sort(),
      ['manifest.json', 'memories.jsonl', 'tombstones.jsonl'],
    );
    const manifest = manifestOf(f);
    assert.equal(manifest['policy'], 'not_exported');
  });

  test('export_requires_output_outside_memory_root', () => {
    const f = fixture();
    f.service.create({ contentClass: 'distilled', kind: 'event', title: 'card', body: 'b' });

    assert.throws(
      () => createAgentExport({ root: f.root, agentId: 'agent_a', outputPath: join(f.root, 'inside.zip') }),
      { name: 'ValidationError' },
    );
  });

  test('export_refuses_existing_output', () => {
    const f = fixture();
    f.service.create({ contentClass: 'distilled', kind: 'event', title: 'card', body: 'b' });
    writeFileSync(f.output, 'existing', 'utf8');

    assert.throws(
      () => createAgentExport({ root: f.root, agentId: 'agent_a', outputPath: f.output, formatVersion: 2 }),
      { name: 'ValidationError' },
    );
    assert.equal(readFileSync(f.output, 'utf8'), 'existing');
  });

  test('export_aborts_when_root_lock_is_held_at_start', () => {
    const f = fixture();
    f.service.create({ contentClass: 'distilled', kind: 'event', title: 'card', body: 'b' });
    const lock = AgentLock.acquire(f.root);

    try {
      assert.throws(
        () => createAgentExport({ root: f.root, agentId: 'agent_a', outputPath: f.output, formatVersion: 2 }),
        { name: 'LockError' },
      );
      assert.equal(existsSync(f.output), false);
    } finally {
      lock.release();
    }
  });

  test('export_aborts_when_deletion_journal_is_nonempty_or_unreadable', () => {
    const f = fixture();
    const card = f.service.create({ contentClass: 'distilled', kind: 'event', title: 'doomed', body: 'b' });
    stageDeletion(f.service.store, card.meta.id);
    assert.throws(
      () => createAgentExport({ root: f.root, agentId: 'agent_a', outputPath: f.output, formatVersion: 2 }),
      { name: 'IntegrityError' },
    );

    const g = fixture();
    g.service.create({ contentClass: 'distilled', kind: 'event', title: 'card', body: 'b' });
    writeFileSync(join(g.service.store.agentDirPath(), 'deletion-journal.json'), '{bad', 'utf8');
    assert.throws(
      () => createAgentExport({ root: g.root, agentId: 'agent_a', outputPath: g.output }),
      { name: 'JournalCorruptError' },
    );
  });

  test('export_aborts_when_quarantine_is_nonempty', () => {
    const f = fixture();
    f.service.create({ contentClass: 'distilled', kind: 'event', title: 'card', body: 'b' });
    const quarantine = f.service.store.quarantineDirPath(true);
    assert.ok(quarantine);
    writeFileSync(join(quarantine, 'orphan.md'), 'orphan', 'utf8');

    assert.throws(
      () => createAgentExport({ root: f.root, agentId: 'agent_a', outputPath: f.output, formatVersion: 2 }),
      { name: 'IntegrityError' },
    );
  });

  test('export_aborts_on_any_scan_issue', () => {
    const f = fixture();
    writeFileSync(
      join(f.service.store.memoriesDirPath(), 'mem-20260101-000002-bbbbbb.md'),
      'no front matter',
      'utf8',
    );

    assert.throws(
      () => createAgentExport({ root: f.root, agentId: 'agent_a', outputPath: f.output, formatVersion: 2 }),
      { name: 'IntegrityError' },
    );
  });

  test('export_rejects_unknown_memory_file', () => {
    const f = fixture();
    f.service.create({ contentClass: 'distilled', kind: 'event', title: 'card', body: 'b' });
    writeFileSync(join(f.service.store.memoriesDirPath(), 'notes.txt'), 'extra', 'utf8');

    assert.throws(
      () => createAgentExport({ root: f.root, agentId: 'agent_a', outputPath: f.output, formatVersion: 2 }),
      { name: 'ValidationError' },
    );
  });

  test('export_does_not_mutate_source_or_call_recovery', () => {
    const root = tempDir();
    const agentPath = join(root, 'agents', 'agent_a');
    mkdirSync(agentPath, { recursive: true });
    writeFileSync(join(agentPath, 'identity.md'), 'identity', 'utf8');
    const output = join(tempDir(), 'zero.zip');

    const manifest = createAgentExport({ root, agentId: 'agent_a', outputPath: output, formatVersion: 2 });
    assert.equal(manifest.memory_count, 0);
    assert.equal(manifest.legacy_count, 0);
    assert.equal(manifest.v1_count, 0);
    assert.deepEqual(manifest.status_counts, { active: 0, superseded: 0, archived: 0 });
    assert.equal(existsSync(join(agentPath, 'memories')), false, 'export must not create memories/');
    assert.equal(existsSync(join(agentPath, 'quarantine')), false, 'export must not create quarantine/');
    assert.equal(existsSync(join(agentPath, 'index.json')), false, 'export must not write an index');
    assert.equal(entriesOf(output).get('memories.jsonl')?.length, 0);
    assert.equal(verifyArchive(readFileSync(output), 'agentmemory-export').valid, true);
  });

  test('export_manifest_reports_tombstone_coverage_unavailable', () => {
    const f = fixture();
    f.service.create({ contentClass: 'distilled', kind: 'event', title: 'card', body: 'b' });

    const manifest = createAgentExport({ root: f.root, agentId: 'agent_a', outputPath: f.output, formatVersion: 2 });
    assert.deepEqual(manifest.deletion_ledger, {
      status: 'unavailable_in_1a',
      complete: false,
      tombstone_count: 0,
    });
    assert.equal(manifest.attachments, 'not_supported_in_1a');
    assert.equal(manifest.relationships, 'not_supported_in_1a');
    assert.equal(entriesOf(f.output).get('tombstones.jsonl')?.length, 0);
  });

  test('export_jsonl_has_one_valid_object_per_record', () => {
    const f = fixture();
    for (let i = 0; i < 4; i += 1) {
      f.service.create({ contentClass: 'distilled', kind: 'event', title: `card ${i}`, body: `body ${i}` });
    }

    const manifest = createAgentExport({ root: f.root, agentId: 'agent_a', outputPath: f.output, formatVersion: 2 });
    const data = entriesOf(f.output).get('memories.jsonl');
    assert.ok(data);
    const lines = data.toString('utf8').trimEnd().split('\n');
    assert.equal(lines.length, manifest.memory_count);
    const ids = new Set<string>();
    for (const line of lines) {
      const record = JSON.parse(line) as Record<string, unknown>;
      assert.equal(record['agent_id'], 'agent_a');
      assert.ok(['legacy', 'v1'].includes(String(record['record_format'])));
      assert.equal(typeof record['body'], 'string');
      assert.match(String(record['source_record_sha256']), /^[0-9a-f]{64}$/);
      ids.add(String(record['id']));
    }
    assert.equal(ids.size, manifest.memory_count);
  });

  test('export_rechecks_lock_before_publishing', () => {
    const f = fixture();
    f.service.create({ contentClass: 'distilled', kind: 'event', title: 'card', body: 'b' });
    const memoriesDir = f.service.store.memoriesDirPath();
    const before = readdirSnapshot(memoriesDir);
    const rootBefore = readdirSnapshot(f.root);

    let calls = 0;
    __setExportLockProbeForTests((root) => {
      calls += 1;
      if (calls >= 3) {
        const held: LockStatus = {
          held: true,
          path: join(root, '.lock'),
          info: {
            version: 1,
            pid: process.pid,
            host: 'test-host',
            nonce: '0'.repeat(16),
            acquiredAt: '2026-11-06T00:00:00.000Z',
          },
          pidAlive: true,
        };
        return held;
      }
      return { held: false, path: join(root, '.lock') };
    });

    try {
      assert.throws(
        () => createAgentExport({ root: f.root, agentId: 'agent_a', outputPath: f.output, formatVersion: 2 }),
        { name: 'LockError' },
      );
    } finally {
      __setExportLockProbeForTests(null);
    }

    assert.equal(calls, 3, 'initial, post-scan and pre-publish checks all ran');
    assert.equal(existsSync(f.output), false, 'no archive may be published');
    assert.deepEqual(readdirSnapshot(memoriesDir), before, 'source cards must not change');
    assert.deepEqual(readdirSnapshot(f.root), rootBefore, 'source root must not change');
  });
});

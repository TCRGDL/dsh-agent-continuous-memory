import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  renameSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, beforeEach, describe, test } from 'node:test';
import { MemoryService } from '../src/core/memory-service.ts';
import { AgentLock } from '../src/core/lock.ts';
import { testService } from '../support/service-fixture.ts';
import { setPolicyFlag } from '../src/core/access-policy.ts';
import { fileIdentity } from '../src/core/fs-safe.ts';
import { writeCardStatus } from '../src/storage/card-update.ts';
import { agentIndexPath } from '../src/core/paths.ts';
import { indexIsFresh, loadIndex, rebuildIndex } from '../src/indexing/indexer.ts';
import type { LegacyKind, MemoryRecord } from '../src/core/memory-types.ts';

const roots: string[] = [];

function tempRoot(): string {
  const dir = mkdtempSync(join(tmpdir(), 'acm-archive-'));
  roots.push(dir);
  return dir;
}

after(() => {
  for (const dir of roots) rmSync(dir, { recursive: true, force: true });
});

let seq = 0;

function writeLegacyCard(service: MemoryService, kind: LegacyKind = 'experience'): string {
  seq += 1;
  const id = `mem-20261005-000001-${seq.toString(16).padStart(6, '0').slice(-6)}`;
  writeFileSync(
    join(service.store.memoriesDirPath(), `${id}.md`),
    [
      '---',
      `id: "${id}"`,
      'agent_id: "agent_a"',
      `kind: "${kind}"`,
      'title: "legacy card"',
      'source_id: "conv-legacy"',
      'event_time: null',
      'recorded_at: "2026-10-05T00:00:00.000Z"',
      'tags: []',
      'contains_raw_conversation: false',
      '---',
      '',
      'legacy body',
      '',
    ].join('\n'),
    'utf8',
  );
  return id;
}

function makeCard(
  service: MemoryService,
  title = 'archive me',
  body = 'body text',
  status?: 'active' | 'superseded' | 'archived',
): MemoryRecord {
  return service.create({
    contentClass: 'distilled',
    kind: 'event',
    title,
    body,
    ...(status === undefined ? {} : { status }),
  });
}

function cardDir(service: MemoryService): string {
  return service.store.memoriesDirPath();
}

describe('archive lifecycle', () => {
  let root: string;
  let service: MemoryService;

  beforeEach(() => {
    root = tempRoot();
    service = testService({ root, agentId: 'agent_a' });
    service.init();
  });

  test('archive_active_v1_sets_archived_status', () => {
    const card = makeCard(service);
    const archived = service.archive(card.meta.id);

    assert.equal(archived.meta.schemaVersion, 1);
    assert.equal(archived.meta.schemaVersion === 1 ? archived.meta.status : null, 'archived');
    const readBack = service.read(card.meta.id);
    assert.equal(readBack.meta.schemaVersion === 1 ? readBack.meta.status : null, 'archived');
  });

  test('archive_preserves_body_and_all_non_status_metadata', () => {
    const card = service.create({
      contentClass: 'distilled',
      kind: 'lesson',
      title: 'preserve me',
      body: 'body stays',
      sourceRefs: ['ref-1'],
      origin: 'learned',
      certainty: 'inferred',
      classifiedBy: 'user_explicit',
      sensitivity: 'sensitive',
      tags: ['t1'],
      supersedes: ['mem-20261001-000001-abcdef'],
    });
    const before = service.read(card.meta.id);
    const after = service.archive(card.meta.id);

    assert.equal(after.body, before.body);
    assert.equal(after.meta.schemaVersion, 1);
    assert.equal(before.meta.schemaVersion, 1);
    if (after.meta.schemaVersion !== 1 || before.meta.schemaVersion !== 1) return;
    assert.deepEqual(
      { ...after.meta, status: 'x' },
      { ...before.meta, status: 'x' },
      'every field except status must be unchanged',
    );
  });

  test('archive_keeps_original_card_on_disk', () => {
    const card = makeCard(service, 'still here', 'kept body');
    service.archive(card.meta.id);

    assert.equal(existsSync(card.filePath), true);
    assert.match(readFileSync(card.filePath, 'utf8'), /kept body/);
  });

  test('archive_legacy_card_is_rejected_without_rewrite', () => {
    const id = writeLegacyCard(service);
    const file = service.store.memoryFilePathFor(id);
    const before = readFileSync(file);

    assert.throws(() => service.archive(id), { name: 'ValidationError' });
    assert.ok(readFileSync(file).equals(before), 'legacy bytes must not change');
  });

  test('legacy_card_bytes_remain_unchanged_after_archive_attempt', () => {
    const id = writeLegacyCard(service, 'fact');
    const file = service.store.memoryFilePathFor(id);
    const before = readFileSync(file);
    assert.throws(() => service.archive(id), { name: 'ValidationError' });
    assert.throws(() => service.unarchive(id), { name: 'ValidationError' });
    assert.ok(readFileSync(file).equals(before));
  });

  test('archive_superseded_card_is_rejected', () => {
    const card = makeCard(service, 'old claim', 'body', 'superseded');
    assert.throws(() => service.archive(card.meta.id), { name: 'ValidationError' });
    const readBack = service.read(card.meta.id);
    assert.equal(readBack.meta.schemaVersion === 1 ? readBack.meta.status : null, 'superseded');
  });

  test('archive_is_idempotent_without_rewriting_file', () => {
    const card = makeCard(service);
    service.archive(card.meta.id);
    const first = readFileSync(card.filePath);

    const again = service.archive(card.meta.id);
    assert.equal(again.meta.schemaVersion === 1 ? again.meta.status : null, 'archived');
    assert.ok(readFileSync(card.filePath).equals(first), 'second archive must not rewrite');
  });

  test('unarchive_archived_card_returns_to_active', () => {
    const card = makeCard(service);
    service.archive(card.meta.id);
    const restored = service.unarchive(card.meta.id);

    assert.equal(restored.meta.schemaVersion === 1 ? restored.meta.status : null, 'active');
  });

  test('unarchive_is_idempotent_without_rewriting_file', () => {
    const card = makeCard(service);
    const first = readFileSync(card.filePath);
    const again = service.unarchive(card.meta.id);

    assert.equal(again.meta.schemaVersion === 1 ? again.meta.status : null, 'active');
    assert.ok(readFileSync(card.filePath).equals(first), 'active -> active must not rewrite');
  });

  test('unarchive_superseded_card_is_rejected', () => {
    const card = makeCard(service, 'old claim', 'body', 'superseded');
    assert.throws(() => service.unarchive(card.meta.id), { name: 'ValidationError' });
  });

  test('list_excludes_archived_by_default', () => {
    const active = makeCard(service, 'active card');
    const archived = makeCard(service, 'archived card');
    service.archive(archived.meta.id);

    const listed = service.list().map((record) => record.meta.id);
    assert.deepEqual(listed, [active.meta.id]);
  });

  test('list_include_archived_returns_archived_cards', () => {
    const archived = makeCard(service, 'archived card');
    service.archive(archived.meta.id);

    const listed = service.list({ includeArchived: true });
    assert.equal(listed.length, 1);
    assert.equal(listed[0]!.meta.id, archived.meta.id);
    assert.equal(listed[0]!.meta.schemaVersion === 1 ? listed[0]!.meta.status : null, 'archived');
  });

  test('search_excludes_archived_metadata_matches_by_default', () => {
    const card = makeCard(service, 'unique metadata needle', 'plain body');
    service.archive(card.meta.id);

    assert.equal(service.search('unique metadata needle').length, 0);
    const withArchived = service.search('unique metadata needle', { includeArchived: true });
    assert.equal(withArchived.length, 1);
    assert.equal(withArchived[0]!.entry.status, 'archived');
  });

  test('search_excludes_archived_body_matches_by_default', () => {
    const card = makeCard(service, 'ordinary title', 'body-only needle phrase');
    service.archive(card.meta.id);

    assert.equal(service.search('body-only needle phrase').length, 0);
    assert.equal(service.search('body-only needle phrase', { includeArchived: true }).length, 1);
  });

  test('search_include_archived_returns_archived_hits', () => {
    const card = makeCard(service, 'include me', 'body');
    service.archive(card.meta.id);

    const hits = service.search('include me', { includeArchived: true });
    assert.equal(hits.length, 1);
    assert.equal(hits[0]!.entry.id, card.meta.id);
  });

  test('active_search_results_precede_superseded_results', () => {
    const superseded = makeCard(service, 'needle superseded', 'body', 'superseded');
    const active = makeCard(service, 'needle active', 'body');

    const hits = service.search('needle');
    assert.equal(hits.length, 2);
    assert.equal(hits[0]!.entry.id, active.meta.id);
    assert.equal(hits[1]!.entry.id, superseded.meta.id);
  });

  test('list_views_excludes_archived_by_default', () => {
    const active = makeCard(service, 'active view');
    const archived = makeCard(service, 'archived view');
    service.archive(archived.meta.id);

    const views = service.listViews();
    assert.deepEqual(views.map((view) => view.id), [active.meta.id]);
  });

  test('list_views_include_archived_returns_projected_archived_cards', () => {
    const superseded = makeCard(service, 'superseded view', 'body', 'superseded');
    const active = makeCard(service, 'active view');
    const archived = makeCard(service, 'archived view');
    service.archive(archived.meta.id);

    const views = service.listViews({ includeArchived: true });
    assert.deepEqual(
      views.map((view) => view.id),
      [active.meta.id, superseded.meta.id, archived.meta.id],
      'active first, then superseded, archived last',
    );
    const projected = views.find((view) => view.id === archived.meta.id);
    assert.ok(projected);
    assert.equal(projected.status, 'archived');
    assert.equal(projected.schemaVersion, 1);
  });

  test('read_by_id_can_read_archived_card', () => {
    const card = makeCard(service);
    service.archive(card.meta.id);

    const read = service.read(card.meta.id);
    assert.equal(read.meta.id, card.meta.id);
    assert.equal(service.readView(card.meta.id).status, 'archived');
  });

  test('archived_card_cannot_enter_model_context_by_explicit_id', () => {
    setPolicyFlag(root, 'allowCloudContext', true);
    const card = makeCard(service, 'archived context', 'secret-ish text');
    service.archive(card.meta.id);

    assert.throws(() => service.contextForModel([card.meta.id]), { name: 'ValidationError' });
  });

  test('rebuild_index_keeps_archived_entry_with_archived_status', () => {
    const card = makeCard(service);
    service.archive(card.meta.id);

    const index = rebuildIndex(service.store);
    const entry = index.entries.find((candidate) => candidate.id === card.meta.id);
    assert.ok(entry, 'the index is a full catalog, not the default recall view');
    assert.equal(entry.status, 'archived');
  });

  test('archive_and_unarchive_invalidate_then_refresh_index', () => {
    const card = makeCard(service);
    service.archive(card.meta.id);

    const archivedIndex = loadIndex(service.store);
    assert.ok(archivedIndex);
    assert.equal(archivedIndex.entries[0]!.status, 'archived');
    assert.equal(indexIsFresh(service.store, archivedIndex), true);

    service.unarchive(card.meta.id);
    const activeIndex = loadIndex(service.store);
    assert.ok(activeIndex);
    assert.equal(activeIndex.entries[0]!.status, 'active');
    assert.equal(indexIsFresh(service.store, activeIndex), true);
  });

  test('index_rebuild_failure_after_archive_reports_partial_commit', () => {
    const card = makeCard(service);
    const indexPath = agentIndexPath(root, 'agent_a');
    rmSync(indexPath);
    mkdirSync(indexPath); // rename onto a directory fails: simulates index trouble

    assert.throws(() => service.archive(card.meta.id), { name: 'PartialCommitError' });
    assert.match(readFileSync(card.filePath, 'utf8'), /^status: "archived"$/m);

    // Clearing the fault must be enough: search() calls ensureIndex(), which
    // rebuilds a stale or missing index from the cards themselves.
    rmSync(indexPath, { recursive: true, force: true });
    const lock = AgentLock.acquire(root);
    const locked = new MemoryService({ root, agentId: 'agent_a', lock });
    try {
      assert.equal(
        locked.search('archive me').length,
        0,
        'the repaired index still hides the archived card by default',
      );
      assert.equal(
        locked.search('archive me', { includeArchived: true }).length,
        1,
        'the card is still findable in the explicit management view',
      );

      const repaired = loadIndex(locked.store);
      assert.ok(repaired, 'search must have rebuilt the index');
      assert.equal(repaired.entries[0]!.status, 'archived');
      assert.equal(indexIsFresh(locked.store, repaired), true);
    } finally {
      lock.release();
    }
  });

  test('archive_rejects_replaced_target_without_overwriting_it', () => {
    const card = makeCard(service, 'original card', 'original body');
    const record = service.store.read(card.meta.id);
    const identity = fileIdentity(record.filePath);
    assert.ok(identity);

    // Replace the file with a different one while keeping the old inode alive.
    const parked = `${card.filePath}.parked`;
    renameSync(card.filePath, parked);
    writeFileSync(card.filePath, 'someone else', 'utf8');

    assert.throws(
      () => writeCardStatus(record, 'archived', identity),
      { name: 'UntrustedFileError' },
    );
    assert.equal(readFileSync(card.filePath, 'utf8'), 'someone else');
    assert.deepEqual(
      readdirSync(cardDir(service)).filter((name) => name.endsWith('.tmp')),
      [],
      'the temporary file must be cleaned up',
    );
  });

  test('card_created_as_archived_is_hidden_from_default_recall', () => {
    setPolicyFlag(root, 'allowCloudContext', true);
    const card = makeCard(service, 'born archived', 'body', 'archived');

    assert.equal(service.list().length, 0);
    assert.equal(service.search('born archived').length, 0);
    assert.equal(service.list({ includeArchived: true }).length, 1);
    assert.throws(() => service.contextForModel([card.meta.id]), { name: 'ValidationError' });
  });

  test('cli_write_does_not_expose_status', (t) => {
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
        'cli archived',
        '--source',
        's1',
        '--content-class',
        'distilled',
        '--body',
        'body',
        '--status',
        'archived',
      ],
      { encoding: 'utf8', env: { ...process.env, AGENT_MEMORY_ROOT: root } },
    );

    if (result.error) return t.skip(`cannot spawn node here: ${result.error.message}`);
    assert.equal(result.status, 1, 'the CLI must refuse a flag it does not support');
    assert.match(String(result.stderr), /--status/);
  });

  test('cli_archive_unarchive_and_filtering', (t) => {
    const card = makeCard(service, 'cli card');
    const cli = join(process.cwd(), 'src', 'cli.ts');
    const ttyCli = join(process.cwd(), 'support', 'tty-cli.mjs');
    const run = (...args: string[]) =>
      spawnSync(process.execPath, [cli, ...args, '--root', root, '--agent', 'agent_a'], {
        encoding: 'utf8',
        env: { ...process.env, AGENT_MEMORY_ROOT: root },
      });
    const runTty = (...args: string[]) =>
      spawnSync(process.execPath, [ttyCli, ...args, '--root', root, '--agent', 'agent_a'], {
        encoding: 'utf8',
        env: { ...process.env, AGENT_MEMORY_ROOT: root },
      });

    const archived = runTty('archive', '--id', card.meta.id, '--legacy-maintenance');
    if (archived.error) return t.skip(`cannot spawn node here: ${archived.error.message}`);
    assert.equal(archived.status, 0, String(archived.stderr));

    assert.equal(run('list').stdout.includes(card.meta.id), false);
    assert.equal(run('list', '--include-archived').stdout.includes(card.meta.id), true);

    const restored = runTty('unarchive', '--id', card.meta.id, '--legacy-maintenance');
    assert.equal(restored.status, 0, String(restored.stderr));
    assert.equal(run('list').stdout.includes(card.meta.id), true);
  });
});

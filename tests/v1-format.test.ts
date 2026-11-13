import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, beforeEach, describe, test } from 'node:test';
import { MemoryService } from '../src/core/memory-service.ts';
import { testService } from '../support/service-fixture.ts';
import { setPolicyFlag } from '../src/core/access-policy.ts';
import { kindOf, certaintyOf, originOf, sourceRefsOf } from '../src/core/meta.ts';
import { rebuildIndex, searchIndex } from '../src/indexing/indexer.ts';
import type { LegacyKind } from '../src/core/memory-types.ts';

const roots: string[] = [];

function tempRoot(): string {
  const dir = mkdtempSync(join(tmpdir(), 'acm-v1-'));
  roots.push(dir);
  return dir;
}

after(() => {
  for (const dir of roots) rmSync(dir, { recursive: true, force: true });
});

let seq = 0;

function writeLegacyCard(service: MemoryService, kind: LegacyKind, sourceId = 'conv-legacy'): string {
  seq += 1;
  const id = `mem-20261002-000001-${seq.toString(16).padStart(6, '0').slice(-6)}`;
  const file = join(service.store.memoriesDirPath(), `${id}.md`);
  writeFileSync(
    file,
    [
      '---',
      `id: "${id}"`,
      'agent_id: "agent_a"',
      `kind: "${kind}"`,
      'title: "legacy card"',
      `source_id: "${sourceId}"`,
      'event_time: null',
      'recorded_at: "2026-10-02T00:00:00.000Z"',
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

describe('v1 format', () => {
  let root: string;
  let service: MemoryService;

  beforeEach(() => {
    root = tempRoot();
    service = testService({ root, agentId: 'agent_a' });
    service.init();
  });

  test('legacy_card_reads_without_rewrite', () => {
    const id = writeLegacyCard(service, 'error');
    const file = service.store.memoryFilePathFor(id);
    const before = readFileSync(file);

    const record = service.read(id);

    assert.ok(readFileSync(file).equals(before), 'reading must not rewrite a legacy card');
    assert.equal(record.meta.schemaVersion, 0);
    assert.equal(kindOf(record.meta), 'lesson');
    assert.equal(record.meta.title, 'legacy card');
  });

  test('new_card_writes_all_v1_fields', () => {
    const card = service.create({
      contentClass: 'distilled',
      kind: 'event',
      title: 'new card',
      sourceRefs: ['ref-1', 'ref-2'],
      body: 'body',
      origin: 'experienced',
      certainty: 'confirmed',
      classifiedBy: 'user_explicit',
      sensitivity: 'sensitive',
      supersedes: ['mem-20261001-000001-abcdef'],
      tags: ['t1'],
    });

    const text = readFileSync(card.filePath, 'utf8');
    for (const key of [
      'schema_version',
      'id',
      'agent_id',
      'kind',
      'origin',
      'content_class',
      'classified_by',
      'certainty',
      'source_refs',
      'status',
      'supersedes',
      'sensitivity',
      'title',
      'event_time',
      'recorded_at',
      'tags',
    ]) {
      assert.match(text, new RegExp(`^${key}:`, 'm'), `missing ${key}`);
    }
    assert.match(text, /^kind: "event"$/m);
    assert.match(text, /^schema_version: "1"$/m);
  });

  test('v1_card_round_trips_without_legacy_projection', () => {
    const card = service.create({
      contentClass: 'distilled',
      kind: 'lesson',
      title: 'round trip',
      sourceRefs: ['r1'],
      body: 'body',
      origin: 'learned',
      certainty: 'inferred',
      classifiedBy: 'migration',
      sensitivity: 'secret',
      supersedes: ['mem-20261001-000001-abcdef'],
    });

    const read = service.read(card.meta.id);
    assert.equal(read.meta.schemaVersion, 1);
    assert.equal(originOf(read.meta), 'learned');
    assert.equal(certaintyOf(read.meta), 'inferred');
    assert.deepEqual(sourceRefsOf(read.meta), ['r1']);
    assert.equal(read.meta.schemaVersion === 1 ? read.meta.classifiedBy : null, 'migration');
    assert.equal(read.meta.schemaVersion === 1 ? read.meta.sensitivity : null, 'secret');
    assert.equal(read.meta.schemaVersion === 1 ? read.meta.status : null, 'active');

    const view = service.readView(card.meta.id);
    assert.equal(view.classifiedBy, 'migration');
    assert.equal(view.sensitivity, 'secret');
    assert.equal(view.tags.includes('legacy_kind:lesson'), false, 'v1 cards get no legacy tag');
  });

  test('legacy_create_kind_compatibility_is_explicit', () => {
    const expected: Record<LegacyKind, { kind: 'event' | 'lesson'; origin: string; certainty: string }> = {
      experience: { kind: 'event', origin: 'experienced', certainty: 'confirmed' },
      relationship: { kind: 'event', origin: 'experienced', certainty: 'confirmed' },
      error: { kind: 'lesson', origin: 'experienced', certainty: 'confirmed' },
      // 'lesson' is identical in both formats: native input, no legacy tag.
      lesson: { kind: 'lesson', origin: 'inferred', certainty: 'uncertain' },
      fact: { kind: 'event', origin: 'learned', certainty: 'inferred' },
    };

    for (const legacyKind of Object.keys(expected) as LegacyKind[]) {
      const card = service.create({
        contentClass: 'distilled',
        kind: legacyKind,
        title: `from ${legacyKind}`,
        body: 'body',
      });
      const record = service.read(card.meta.id);
      const want = expected[legacyKind];
      assert.equal(kindOf(record.meta), want.kind, legacyKind);
      assert.equal(originOf(record.meta), want.origin, legacyKind);
      assert.equal(certaintyOf(record.meta), want.certainty, legacyKind);
      if (legacyKind === 'lesson') {
        assert.equal(
          record.meta.tags.includes('legacy_kind:lesson'),
          false,
          'a native v1 lesson must not claim a legacy origin',
        );
      } else {
        assert.ok(record.meta.tags.includes(`legacy_kind:${legacyKind}`), legacyKind);
      }
    }
  });

  test('mixed_legacy_and_v1_cards_rebuild_and_search', () => {
    const legacyId = writeLegacyCard(service, 'experience');
    const v1 = service.create({
      contentClass: 'distilled',
      kind: 'event',
      title: 'v1 neighbour',
      sourceRefs: ['conv-v1'],
      body: 'body',
    });

    const index = rebuildIndex(service.store);
    assert.equal(index.entries.length, 2);
    assert.deepEqual(
      index.entries.map((entry) => entry.id).sort(),
      [legacyId, v1.meta.id].sort(),
    );

    assert.equal(searchIndex(index, 'legacy card').length, 1);
    assert.equal(searchIndex(index, 'v1 neighbour').length, 1);
    assert.equal(searchIndex(index, 'event').length, 2);
  });

  test('source_refs_search_compatibility', () => {
    writeLegacyCard(service, 'fact', 'conv-legacy-9');
    service.create({
      contentClass: 'distilled',
      kind: 'event',
      title: 'modern card',
      sourceRefs: ['ref-alpha', 'ref-beta'],
      body: 'body',
    });

    const index = rebuildIndex(service.store);
    assert.equal(searchIndex(index, 'conv-legacy-9').length, 1, 'legacy source_id searchable');
    assert.equal(searchIndex(index, 'ref-alpha').length, 1, 'first source ref searchable');
    assert.equal(searchIndex(index, 'ref-beta').length, 1, 'every source ref searchable');
  });

  test('malformed_v1_card_fails_closed', () => {
    const dir = service.store.memoriesDirPath();
    const cases: Array<[string, string]> = [
      [
        'missing-field',
        [
          'id: "mem-20261003-000001-aaaaaa"',
          'agent_id: "agent_a"',
          'kind: "event"',
          'origin: "experienced"',
          'content_class: "distilled"',
          'classified_by: "host"',
          'source_refs: []',
          'status: "active"',
          'supersedes: []',
          'sensitivity: "normal"',
          'title: "broken"',
          'recorded_at: "2026-10-03T00:00:00.000Z"',
        ].join('\n'),
      ],
      [
        'legacy-kind-in-v1',
        [
          'kind: "fact"',
          'origin: "experienced"',
          'content_class: "distilled"',
          'classified_by: "host"',
          'certainty: "confirmed"',
          'source_refs: []',
          'status: "active"',
          'supersedes: []',
          'sensitivity: "normal"',
          'title: "broken"',
          'recorded_at: "2026-10-03T00:00:00.000Z"',
        ].join('\n'),
      ],
      [
        'unknown-version',
        [
          'kind: "event"',
          'origin: "experienced"',
          'content_class: "distilled"',
          'classified_by: "host"',
          'certainty: "confirmed"',
          'source_refs: []',
          'status: "active"',
          'supersedes: []',
          'sensitivity: "normal"',
          'title: "broken"',
          'recorded_at: "2026-10-03T00:00:00.000Z"',
        ].join('\n'),
      ],
    ];

    const versions = ['"1"', '"1"', '"2"'];
    cases.forEach(([name, fields], i) => {
      const id = `mem-20261003-00000${i + 1}-aaaaa${i}`;
      writeFileSync(
        join(dir, `${id}.md`),
        `---\nschema_version: ${versions[i]}\nid: "${id}"\nagent_id: "agent_a"\n${fields}\n---\n\nbody\n`,
        'utf8',
      );

      assert.throws(
        () => service.read(id),
        { name: 'ValidationError' },
        `${name} must not be read as legacy`,
      );

      const issues = service.diagnostics().filter((issue) => issue.file.includes(id));
      assert.equal(issues.length, 1, `${name} must appear as a scan issue`);
      assert.equal(issues[0]!.severity, 'data', `${name} is unreadable data, not tampering`);
    });
  });

  test('v1_create_rejects_legacy_classified_by', () => {
    const dir = service.store.memoriesDirPath();
    const before = readdirSync(dir).filter((name) => name.endsWith('.md')).length;

    assert.throws(
      () =>
        service.create({
          contentClass: 'distilled',
          kind: 'lesson',
          title: 'claims to be legacy',
          body: 'body',
          classifiedBy: 'legacy',
        }),
      { name: 'ValidationError' },
    );

    const after = readdirSync(dir).filter((name) => name.endsWith('.md')).length;
    assert.equal(after, before, 'a rejected create must not leave a card behind');
  });

  test('duplicate_v1_frontmatter_key_fails_closed', () => {
    const dir = service.store.memoriesDirPath();
    const base = [
      'agent_id: "agent_a"',
      'origin: "experienced"',
      'content_class: "distilled"',
      'classified_by: "host"',
      'certainty: "confirmed"',
      'source_refs: []',
      'status: "active"',
      'supersedes: []',
      'sensitivity: "normal"',
      'title: "duplicate"',
      'recorded_at: "2026-10-04T00:00:00.000Z"',
    ];

    const cases: Array<[string, string[], string]> = [
      [
        'duplicate-kind',
        [
          'schema_version: "1"',
          'id: "mem-20261004-000001-aaaaaa"',
          'kind: "event"',
          ...base,
          'kind: "lesson"',
        ],
        'mem-20261004-000001-aaaaaa',
      ],
      [
        'duplicate-version',
        [
          'schema_version: "1"',
          'id: "mem-20261004-000002-bbbbbb"',
          'kind: "event"',
          ...base,
          'schema_version: "1"',
        ],
        'mem-20261004-000002-bbbbbb',
      ],
    ];

    for (const [name, lines, id] of cases) {
      writeFileSync(join(dir, `${id}.md`), `---\n${lines.join('\n')}\n---\n\nbody\n`, 'utf8');

      assert.throws(() => service.read(id), { name: 'ValidationError' }, name);
      const issues = service.diagnostics().filter((issue) => issue.file.includes(id));
      assert.equal(issues.length, 1, name);
      assert.equal(issues[0]!.severity, 'data', name);
    }
  });

  test('new_card_defaults_do_not_bypass_egress_policy', () => {
    const v1 = service.create({
      contentClass: 'distilled',
      kind: 'event',
      title: 'normal sensitivity',
      body: 'distilled text',
    });

    setPolicyFlag(root, 'allowCloudContext', false);
    assert.throws(() => service.contextForModel([v1.meta.id]), { name: 'PolicyError' });

    setPolicyFlag(root, 'allowCloudContext', true);
    assert.match(service.contextForModel([v1.meta.id]), /distilled text/);

    const raw = service.create({
      contentClass: 'raw_conversation',
      kind: 'event',
      title: 'raw text',
      body: 'verbatim dialogue',
    });
    setPolicyFlag(root, 'allowRawConversationEgress', false);
    assert.throws(() => service.contextForModel([raw.meta.id]), { name: 'PolicyError' });

    setPolicyFlag(root, 'allowRawConversationEgress', true);
    assert.match(service.contextForModel([raw.meta.id]), /verbatim dialogue/);

    assert.equal(existsSync(v1.filePath), true);
  });
});

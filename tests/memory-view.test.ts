import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, beforeEach, describe, test } from 'node:test';
import { MemoryService } from '../src/core/memory-service.ts';
import { testService } from '../support/service-fixture.ts';
import { projectMemory } from '../src/core/memory-view.ts';
import type { LegacyKind } from '../src/core/memory-types.ts';

const roots: string[] = [];

function tempRoot(): string {
  const dir = mkdtempSync(join(tmpdir(), 'acm-view-'));
  roots.push(dir);
  return dir;
}

after(() => {
  for (const dir of roots) rmSync(dir, { recursive: true, force: true });
});

let seq = 0;

/**
 * Write a legacy card exactly as the prototype did: no `schema_version`, the
 * original five fields. The projection tests must not depend on `create()`,
 * which now writes v1 cards.
 */
function writeLegacyCard(
  service: MemoryService,
  kind: LegacyKind,
  overrides: { sourceId?: string; containsRawConversation?: boolean; tags?: string[] } = {},
): { id: string; filePath: string } {
  seq += 1;
  const suffix = seq.toString(16).padStart(6, '0').slice(-6);
  const id = `mem-20261001-000001-${suffix}`;
  const filePath = join(service.store.memoriesDirPath(), `${id}.md`);
  const text = [
    '---',
    `id: "${id}"`,
    'agent_id: "agent_a"',
    `kind: "${kind}"`,
    'title: "legacy card"',
    `source_id: "${overrides.sourceId ?? 'conv-legacy'}"`,
    'event_time: null',
    'recorded_at: "2026-10-01T00:00:00.000Z"',
    `tags: ${JSON.stringify(overrides.tags ?? [])}`,
    `contains_raw_conversation: ${overrides.containsRawConversation ? 'true' : 'false'}`,
    '---',
    '',
    'legacy body',
    '',
  ].join('\n');
  writeFileSync(filePath, text, 'utf8');
  return { id, filePath };
}

describe('memory view projection', () => {
  let service: MemoryService;

  beforeEach(() => {
    service = testService({ root: tempRoot(), agentId: 'agent_a' });
    service.init();
  });

  test('legacy_card_projection_preserves_bytes', () => {
    const card = writeLegacyCard(service, 'experience');
    const before = readFileSync(card.filePath);

    const view = service.readView(card.id);
    service.listViews();

    const after = readFileSync(card.filePath);
    assert.ok(before.equals(after), 'projection must not rewrite the card');
    assert.equal(view.id, card.id);
    assert.equal(view.schemaVersion, 1);
  });

  test('kind_maps_to_event_or_lesson', () => {
    const expected: Record<LegacyKind, 'event' | 'lesson'> = {
      experience: 'event',
      relationship: 'event',
      error: 'lesson',
      lesson: 'lesson',
      fact: 'event',
    };
    const ids = new Map<string, LegacyKind>();
    for (const kind of Object.keys(expected) as LegacyKind[]) {
      ids.set(writeLegacyCard(service, kind).id, kind);
    }

    const views = service.listViews();
    assert.equal(views.length, 5);
    for (const view of views) {
      assert.equal(view.kind, expected[ids.get(view.id)!]);
    }
  });

  test('certainty_defaults_to_uncertain_when_unknown', () => {
    const lesson = writeLegacyCard(service, 'lesson');
    const fact = writeLegacyCard(service, 'fact');
    const experience = writeLegacyCard(service, 'experience');

    assert.equal(service.readView(lesson.id).certainty, 'uncertain');
    assert.equal(service.readView(fact.id).certainty, 'inferred');
    assert.equal(service.readView(experience.id).certainty, 'confirmed');
  });

  test('legacy_kind_kept_as_tag', () => {
    const card = writeLegacyCard(service, 'error');
    const view = service.readView(card.id);

    assert.ok(view.tags.includes('legacy_kind:error'));
    // The tag is a projection, not a disk change.
    assert.equal(service.read(card.id).meta.tags.includes('legacy_kind:error'), false);
  });

  test('content class and source refs are projected from the legacy fields', () => {
    const distilled = writeLegacyCard(service, 'lesson');
    const raw = writeLegacyCard(service, 'lesson', { containsRawConversation: true });

    assert.equal(service.readView(distilled.id).contentClass, 'distilled');
    assert.equal(service.readView(raw.id).contentClass, 'raw_conversation');
    assert.deepEqual(service.readView(distilled.id).sourceRefs, ['conv-legacy']);
  });

  test('projection fills the remaining contract fields conservatively', () => {
    const card = writeLegacyCard(service, 'fact');
    const view = service.readView(card.id);

    assert.equal(view.classifiedBy, 'legacy');
    assert.equal(view.status, 'active');
    assert.deepEqual(view.supersedes, []);
    assert.equal(view.sensitivity, 'normal');
  });

  test('the view is a copy: mutating it does not affect the store', () => {
    const card = writeLegacyCard(service, 'lesson');
    const view = service.readView(card.id);
    view.tags.push('mutated');

    assert.equal(service.readView(card.id).tags.includes('mutated'), false);
  });

  test('projectMemory works on a record read directly from the store', () => {
    const card = writeLegacyCard(service, 'relationship');
    const projected = projectMemory(service.store.read(card.id));

    assert.equal(projected.kind, 'event');
    assert.equal(projected.origin, 'experienced');
  });
});

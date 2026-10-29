import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, beforeEach, describe, test } from 'node:test';
import { MemoryService } from '../src/core/memory-service.ts';
import { projectMemory } from '../src/core/memory-view.ts';
import type { CreateMemoryInput, MemoryKind } from '../src/core/memory-types.ts';

const roots: string[] = [];

function tempRoot(): string {
  const dir = mkdtempSync(join(tmpdir(), 'acm-view-'));
  roots.push(dir);
  return dir;
}

after(() => {
  for (const dir of roots) rmSync(dir, { recursive: true, force: true });
});

const BASE: Omit<CreateMemoryInput, 'kind' | 'contentClass'> = {
  title: 'projection fixture',
  sourceId: 'conv-1',
  body: 'body text',
};

describe('memory view projection', () => {
  let service: MemoryService;

  beforeEach(() => {
    service = new MemoryService({ root: tempRoot(), agentId: 'agent_a' });
  });

  test('legacy_card_projection_preserves_bytes', () => {
    const card = service.create({ ...BASE, kind: 'experience', contentClass: 'distilled' });
    const before = readFileSync(card.filePath);

    const view = service.readView(card.meta.id);
    service.listViews();

    const after = readFileSync(card.filePath);
    assert.ok(before.equals(after), 'projection must not rewrite the card');
    assert.equal(view.id, card.meta.id);
    assert.equal(view.schemaVersion, 1);
  });

  test('kind_maps_to_event_or_lesson', () => {
    const expected: Record<MemoryKind, 'event' | 'lesson'> = {
      experience: 'event',
      relationship: 'event',
      error: 'lesson',
      lesson: 'lesson',
      fact: 'event',
    };
    const ids = new Map<string, MemoryKind>();
    for (const kind of Object.keys(expected) as MemoryKind[]) {
      const card = service.create({ ...BASE, kind, contentClass: 'distilled' });
      ids.set(card.meta.id, kind);
    }

    const views = service.listViews();
    assert.equal(views.length, 5);
    for (const view of views) {
      assert.equal(view.kind, expected[ids.get(view.id)!]);
    }
  });

  test('certainty_defaults_to_uncertain_when_unknown', () => {
    const lesson = service.create({ ...BASE, kind: 'lesson', contentClass: 'distilled' });
    const fact = service.create({ ...BASE, kind: 'fact', contentClass: 'distilled' });
    const experience = service.create({ ...BASE, kind: 'experience', contentClass: 'distilled' });

    assert.equal(service.readView(lesson.meta.id).certainty, 'uncertain');
    assert.equal(service.readView(fact.meta.id).certainty, 'inferred');
    assert.equal(service.readView(experience.meta.id).certainty, 'confirmed');
  });

  test('legacy_kind_kept_as_tag', () => {
    const card = service.create({ ...BASE, kind: 'error', contentClass: 'distilled' });
    const view = service.readView(card.meta.id);

    assert.ok(view.tags.includes('legacy_kind:error'));
    // The tag is a projection, not a disk change.
    assert.equal(service.read(card.meta.id).meta.tags.includes('legacy_kind:error'), false);
  });

  test('content class and source refs are projected from the legacy fields', () => {
    const distilled = service.create({ ...BASE, kind: 'lesson', contentClass: 'distilled' });
    const raw = service.create({ ...BASE, kind: 'lesson', contentClass: 'raw' });

    assert.equal(service.readView(distilled.meta.id).contentClass, 'distilled');
    assert.equal(service.readView(raw.meta.id).contentClass, 'raw_conversation');
    assert.deepEqual(service.readView(distilled.meta.id).sourceRefs, ['conv-1']);
  });

  test('projection fills the remaining contract fields conservatively', () => {
    const card = service.create({ ...BASE, kind: 'fact', contentClass: 'distilled' });
    const view = service.readView(card.meta.id);

    assert.equal(view.classifiedBy, 'legacy');
    assert.equal(view.status, 'active');
    assert.deepEqual(view.supersedes, []);
    assert.equal(view.sensitivity, 'normal');
  });

  test('the view is a copy: mutating it does not affect the store', () => {
    const card = service.create({ ...BASE, kind: 'lesson', contentClass: 'distilled' });
    const view = service.readView(card.meta.id);
    view.tags.push('mutated');

    assert.equal(service.readView(card.meta.id).tags.includes('mutated'), false);
  });

  test('projectMemory works on a record read directly from the store', () => {
    const card = service.create({ ...BASE, kind: 'relationship', contentClass: 'distilled' });
    const projected = projectMemory(service.store.read(card.meta.id));

    assert.equal(projected.kind, 'event');
    assert.equal(projected.origin, 'experienced');
  });
});

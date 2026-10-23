import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, beforeEach, describe, test } from 'node:test';
import { MemoryService } from '../src/core/memory-service.ts';
import {
  ensureIndex,
  indexIsFresh,
  loadIndex,
  rebuildIndex,
  searchIndex,
  summarizeIndex,
} from '../src/indexing/indexer.ts';
import { agentIndexPath } from '../src/core/paths.ts';

const roots: string[] = [];

function tempRoot(): string {
  const dir = mkdtempSync(join(tmpdir(), 'acm-index-'));
  roots.push(dir);
  return dir;
}

after(() => {
  for (const dir of roots) rmSync(dir, { recursive: true, force: true });
});

describe('index', () => {
  let service: MemoryService;

  beforeEach(() => {
    service = new MemoryService({ root: tempRoot(), agentId: 'agent_a' });
  });

  test('rebuild scans Markdown files and records sha256 per entry', () => {
    const card = service.create({ kind: 'lesson', title: '索引可重建', sourceId: 'conv-1', body: 'x' });
    const index = rebuildIndex(service.store);

    assert.equal(index.entries.length, 1);
    const entry = index.entries[0]!;
    assert.equal(entry.id, card.meta.id);
    assert.match(entry.path, /^agents\/agent_a\/memories\/mem-.+\.md$/);
    assert.match(entry.sha256, /^[0-9a-f]{64}$/);
    assert.ok(existsSync(agentIndexPath(service.root, 'agent_a')));
  });

  test('deleting index.json is safe: it is rebuilt from the memory files', () => {
    service.create({ kind: 'fact', title: 'one', sourceId: 'c', body: 'x' });
    rebuildIndex(service.store);
    rmSync(agentIndexPath(service.root, 'agent_a'));

    assert.equal(loadIndex(service.store), null);
    assert.equal(ensureIndex(service.store).entries.length, 1);
  });

  test('editing a memory file makes the index stale, and ensureIndex refreshes it', () => {
    const card = service.create({ kind: 'fact', title: 'edit me', sourceId: 'c', body: 'before' });
    const first = rebuildIndex(service.store);
    assert.ok(indexIsFresh(service.store, first));

    writeFileSync(card.filePath, readFileSync(card.filePath, 'utf8').replace('before', 'after'), 'utf8');

    assert.equal(indexIsFresh(service.store, first), false);
    const refreshed = ensureIndex(service.store);
    assert.equal(refreshed.entries.length, 1);
    assert.notEqual(refreshed.generatedAt, first.generatedAt);
  });

  test('a deleted memory disappears from the rebuilt index', () => {
    const card = service.create({ kind: 'fact', title: 'temp', sourceId: 'c', body: 'x' });
    rebuildIndex(service.store);
    service.remove(card.meta.id);
    assert.equal(rebuildIndex(service.store).entries.length, 0);
  });

  test('search matches title, source and kind; empty query returns nothing', () => {
    service.create({ kind: 'lesson', title: '沙箱权限', sourceId: 'conv-42', body: 'x' });
    service.create({ kind: 'fact', title: '别的', sourceId: 'conv-7', body: 'y' });
    const index = rebuildIndex(service.store);

    assert.equal(searchIndex(index, '沙箱').length, 1);
    assert.equal(searchIndex(index, 'conv-42').length, 1);
    assert.equal(searchIndex(index, 'lesson').length, 1);
    assert.equal(searchIndex(index, '   ').length, 0);
    assert.match(summarizeIndex(index), /entries=2/);
  });

  test('a truncated index.json is treated as a stale cache and rebuilt', () => {
    service.create({ kind: 'fact', title: 'survivor', sourceId: 'c', body: 'x' });
    rebuildIndex(service.store);
    const file = agentIndexPath(service.root, 'agent_a');

    writeFileSync(file, '{"version":1,"agentId":"agent_a","entries":[', 'utf8');
    const rebuilt = ensureIndex(service.store);
    assert.equal(rebuilt.entries.length, 1);
    assert.equal(rebuilt.entries[0]!.title, 'survivor');
  });

  test('an empty or structurally wrong index.json is rebuilt', () => {
    service.create({ kind: 'fact', title: 'one', sourceId: 'c', body: 'x' });
    rebuildIndex(service.store);
    const file = agentIndexPath(service.root, 'agent_a');

    writeFileSync(file, '', 'utf8');
    assert.equal(ensureIndex(service.store).entries.length, 1);

    writeFileSync(file, JSON.stringify({ version: 1, agentId: 'agent_a', entries: 'nope' }), 'utf8');
    assert.equal(ensureIndex(service.store).entries.length, 1);

    writeFileSync(file, JSON.stringify({ version: 1, agentId: 'agent_b', entries: [] }), 'utf8');
    assert.equal(ensureIndex(service.store).entries.length, 1);
  });

  test('search reaches body text and returns a short excerpt', () => {
    service.create({
      kind: 'lesson',
      title: '一个看不出内容的标题',
      sourceId: 'conv-9',
      body: '当时 Node 报 EPERM，原因是管道 stdio 在受限环境里不可用。',
    });
    service.create({ kind: 'fact', title: '无关', sourceId: 'conv-10', body: '什么都没有' });

    const bodyHits = service.search('eperm');
    assert.equal(bodyHits.length, 1);
    assert.equal(bodyHits[0]!.matchedIn, 'body');
    assert.match(bodyHits[0]!.excerpt, /EPERM/);

    const metaHits = service.search('看不出');
    assert.equal(metaHits[0]!.matchedIn, 'meta');
    assert.equal(metaHits[0]!.excerpt, '');

    assert.deepEqual(service.search('  '), []);
  });
});

import assert from 'node:assert/strict';
import {
  existsSync,
  linkSync,
  lstatSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, beforeEach, describe, test } from 'node:test';
import { MemoryService } from '../src/core/memory-service.ts';
import { testService } from '../support/service-fixture.ts';
import { IntegrityError } from '../src/core/errors.ts';
import { readFileVerified } from '../src/core/fs-safe.ts';
import { rebuildIndexWith } from '../src/indexing/rebuild-internal.ts';
import { memoryFilePath } from '../src/core/paths.ts';
import {
  ensureIndex,
  indexIsFresh,
  loadIndex,
  rebuildIndex,
  searchIndex,
  summarizeIndex,
} from '../src/indexing/indexer.ts';
import { agentDir, agentIndexPath } from '../src/core/paths.ts';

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
    service = testService({ root: tempRoot(), agentId: 'agent_a' });
  });

  test('rebuild scans Markdown files and records sha256 per entry', () => {
    const card = service.create({
        contentClass: 'distilled', kind: 'lesson', title: '索引可重建', sourceId: 'conv-1', body: 'x' });
    const index = rebuildIndex(service.store);

    assert.equal(index.entries.length, 1);
    const entry = index.entries[0]!;
    assert.equal(entry.id, card.meta.id);
    assert.match(entry.path, /^agents\/agent_a\/memories\/mem-.+\.md$/);
    assert.match(entry.sha256, /^[0-9a-f]{64}$/);
    assert.ok(existsSync(agentIndexPath(service.root, 'agent_a')));
  });

  test('deleting index.json is safe: it is rebuilt from the memory files', () => {
    service.create({
        contentClass: 'distilled', kind: 'fact', title: 'one', sourceId: 'c', body: 'x' });
    rebuildIndex(service.store);
    rmSync(agentIndexPath(service.root, 'agent_a'));

    assert.equal(loadIndex(service.store), null);
    assert.equal(ensureIndex(service.store).entries.length, 1);
  });

  test('editing a memory file makes the index stale, and ensureIndex refreshes it', () => {
    const card = service.create({
        contentClass: 'distilled', kind: 'fact', title: 'edit me', sourceId: 'c', body: 'before' });
    const first = rebuildIndex(service.store);
    assert.ok(indexIsFresh(service.store, first));

    writeFileSync(card.filePath, readFileSync(card.filePath, 'utf8').replace('before', 'after'), 'utf8');

    assert.equal(indexIsFresh(service.store, first), false);
    const refreshed = ensureIndex(service.store);
    assert.equal(refreshed.entries.length, 1);
    assert.notEqual(refreshed.entries[0]?.sha256, first.entries[0]?.sha256);
  });

  test('a deleted memory disappears from the rebuilt index', () => {
    const card = service.create({
        contentClass: 'distilled', kind: 'fact', title: 'temp', sourceId: 'c', body: 'x' });
    rebuildIndex(service.store);
    service.remove(card.meta.id);
    assert.equal(rebuildIndex(service.store).entries.length, 0);
  });

  test('search matches title, source and kind; empty query returns nothing', () => {
    service.create({
        contentClass: 'distilled', kind: 'lesson', title: '沙箱权限', sourceId: 'conv-42', body: 'x' });
    service.create({
        contentClass: 'distilled', kind: 'fact', title: '别的', sourceId: 'conv-7', body: 'y' });
    const index = rebuildIndex(service.store);

    assert.equal(searchIndex(index, '沙箱').length, 1);
    assert.equal(searchIndex(index, 'conv-42').length, 1);
    assert.equal(searchIndex(index, 'lesson').length, 1);
    assert.equal(searchIndex(index, '   ').length, 0);
    assert.match(summarizeIndex(index), /entries=2/);
  });

  test('a planted index.json.tmp link is never written through', (t) => {
    service.create({
        contentClass: 'distilled', kind: 'fact', title: 'one', sourceId: 'c', body: 'x' });
    const dir = agentDir(service.root, 'agent_a');
    const victim = join(service.root, 'victim.txt');
    writeFileSync(victim, 'ORIGINAL', 'utf8');

    try {
      linkSync(victim, join(dir, 'index.json.tmp'));
    } catch {
      return t.skip('cannot create hard links here');
    }

    rebuildIndex(service.store);
    assert.equal(readFileSync(victim, 'utf8'), 'ORIGINAL');
  });

  test('a linked index.json is replaced rather than written through', (t) => {
    service.create({
        contentClass: 'distilled', kind: 'fact', title: 'one', sourceId: 'c', body: 'x' });
    const indexPath = agentIndexPath(service.root, 'agent_a');
    const victim = join(service.root, 'victim.txt');
    writeFileSync(victim, 'ORIGINAL', 'utf8');

    rmSync(indexPath);
    try {
      linkSync(victim, indexPath);
    } catch {
      return t.skip('cannot create hard links here');
    }

    const index = rebuildIndex(service.store);
    assert.equal(index.entries.length, 1);
    assert.equal(readFileSync(victim, 'utf8'), 'ORIGINAL');
    assert.equal(lstatSync(indexPath).isSymbolicLink(), false);
  });

  test('hand-edited index metadata is detected as stale even when the hash matches', () => {
    service.create({
        contentClass: 'distilled', kind: 'fact', title: 'REAL TITLE', sourceId: 'c', body: 'x' });
    rebuildIndex(service.store);
    const file = agentIndexPath(service.root, 'agent_a');

    const forged = JSON.parse(readFileSync(file, 'utf8'));
    forged.entries[0].title = 'FORGED TITLE';
    forged.entries[0].kind = 'error';
    writeFileSync(file, JSON.stringify(forged), 'utf8');

    const loaded = loadIndex(service.store);
    assert.ok(loaded);
    assert.equal(indexIsFresh(service.store, loaded), false);

    const refreshed = ensureIndex(service.store);
    assert.equal(refreshed.entries[0]!.title, 'REAL TITLE');
    assert.equal(refreshed.entries[0]!.kind, 'event');
  });

  for (const code of ['EACCES', 'EPERM', 'EIO', 'EBUSY', 'ELOOP', 'ENOTDIR', 'EINVAL', 'ESTALE']) {
    test(`a ${code} during scan aborts the rebuild and keeps the previous index`, () => {
      const card = service.create({
        contentClass: 'distilled',
        kind: 'fact',
        title: 'kept',
        sourceId: 'c',
        body: 'x',
      });
      rebuildIndex(service.store);
      const indexPath = agentIndexPath(service.root, 'agent_a');
      const before = readFileSync(indexPath, 'utf8');

      const deny = (path: string): Buffer => {
        if (path === card.filePath) {
          const error = new Error(`${code}: simulated`) as NodeJS.ErrnoException;
          error.code = code;
          throw error;
        }
        return readFileVerified(path);
      };

      assert.throws(
        () => rebuildIndexWith(service.store, deny),
        (error: NodeJS.ErrnoException) => error.code === code,
      );

      assert.equal(readFileSync(indexPath, 'utf8'), before, 'old index must survive');
      assert.equal(loadIndex(service.store)?.entries.length, 1);
    });
  }

  test('a data error is recorded as an issue and does not abort the scan', () => {
    const card = service.create({
      contentClass: 'distilled',
      kind: 'fact',
      title: 'good',
      sourceId: 'c',
      body: 'x',
    });
    const broken = 'mem-20260101-000000-dead00';
    writeFileSync(
      memoryFilePath(service.root, 'agent_a', broken),
      '---\nid: "not-the-filename"\nagent_id: "agent_a"\n---\n',
      'utf8',
    );

    const scan = service.store.scan();
    assert.equal(scan.records.length, 1);
    assert.equal(scan.records[0]!.meta.id, card.meta.id);
    assert.equal(scan.issues.length, 1);
    assert.equal(scan.issues[0]!.file, `${broken}.md`);

    // A partial-but-valid index is fine here: the good card stays searchable.
    assert.equal(rebuildIndex(service.store).entries.length, 1);
  });

  test('an integrity issue blocks rebuild, ensure and freshness, and names the card', () => {
    const card = service.create({
      contentClass: 'distilled',
      kind: 'fact',
      title: 'owned by A',
      sourceId: 'c',
      body: 'x',
    });
    rebuildIndex(service.store);
    const indexPath = agentIndexPath(service.root, 'agent_a');
    const before = readFileSync(indexPath, 'utf8');

    // Rewrite the front matter so the file claims another agent.
    const text = readFileSync(card.filePath, 'utf8').replace(
      'agent_id: "agent_a"',
      'agent_id: "agent_b"',
    );
    writeFileSync(card.filePath, text, 'utf8');

    let caught: unknown;
    try {
      rebuildIndex(service.store);
    } catch (error) {
      caught = error;
    }
    assert.ok(caught instanceof IntegrityError, 'expected an IntegrityError');
    assert.match(caught.message, /incomplete scan/);
    assert.equal(caught.details.length, 1);
    assert.match(caught.details[0]!, new RegExp(`${card.meta.id}\\.md`));
    assert.match(caught.details[0]!, /belongs to agent agent_b/);
    assert.equal(readFileSync(indexPath, 'utf8'), before, 'old index must survive');

    // Same rule for ensureIndex(): refuse, do not overwrite.
    assert.throws(() => ensureIndex(service.store), { name: 'IntegrityError' });
    assert.equal(readFileSync(indexPath, 'utf8'), before);

    // And the index on disk must not be served as fresh.
    const loaded = loadIndex(service.store);
    assert.ok(loaded);
    assert.equal(indexIsFresh(service.store, loaded), false);

    // Search goes through ensureIndex, so the caller sees the same reason.
    assert.throws(() => service.search('owned'), { name: 'IntegrityError' });
  });

  test('a truncated index.json is treated as a stale cache and rebuilt', () => {
    service.create({
        contentClass: 'distilled', kind: 'fact', title: 'survivor', sourceId: 'c', body: 'x' });
    rebuildIndex(service.store);
    const file = agentIndexPath(service.root, 'agent_a');

    writeFileSync(file, '{"version":1,"agentId":"agent_a","entries":[', 'utf8');
    const rebuilt = ensureIndex(service.store);
    assert.equal(rebuilt.entries.length, 1);
    assert.equal(rebuilt.entries[0]!.title, 'survivor');
  });

  test('an empty or structurally wrong index.json is rebuilt', () => {
    service.create({
        contentClass: 'distilled', kind: 'fact', title: 'one', sourceId: 'c', body: 'x' });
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
        contentClass: 'distilled',
      kind: 'lesson',
      title: '一个看不出内容的标题',
      sourceId: 'conv-9',
      body: '当时 Node 报 EPERM，原因是管道 stdio 在受限环境里不可用。',
    });
    service.create({
        contentClass: 'distilled', kind: 'fact', title: '无关', sourceId: 'conv-10', body: '什么都没有' });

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

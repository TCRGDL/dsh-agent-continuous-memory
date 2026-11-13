import assert from 'node:assert/strict';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, beforeEach, describe, test } from 'node:test';
import { MemoryService } from '../src/core/memory-service.ts';
import { testService } from '../support/service-fixture.ts';
import { contentClassOf, sourceRefsOf } from '../src/core/meta.ts';
import { MEMORY_ID_RE, setPolicyFlag } from '../src/core/access-policy.ts';
import { agentIndexPath, memoryFilePath } from '../src/core/paths.ts';

const roots: string[] = [];

function tempRoot(): string {
  const dir = mkdtempSync(join(tmpdir(), 'acm-service-'));
  roots.push(dir);
  return dir;
}

after(() => {
  for (const dir of roots) rmSync(dir, { recursive: true, force: true });
});

describe('MemoryService', () => {
  let root: string;
  let service: MemoryService;

  beforeEach(() => {
    root = tempRoot();
    service = testService({ root, agentId: 'agent_a' });
  });

  test('creates a Markdown card with front matter and reads it back', () => {
    const created = service.create({
        contentClass: 'distilled',
      kind: 'lesson',
      title: '沙箱里 node --test 会 EPERM',
      sourceId: 'conv-2026-10-23-a',
      body: 'Node 的测试运行器给每个文件开子进程，管道 stdio 在受限沙箱里会失败。\n改为直接运行单个测试文件。',
      tags: ['sandbox', 'node'],
      eventTime: '2026-10-23T12:00:00+08:00',
    });

    assert.match(created.meta.id, MEMORY_ID_RE);
    assert.equal(created.meta.agentId, 'agent_a');
    assert.equal(contentClassOf(created.meta), 'distilled');

    const onDisk = readFileSync(created.filePath, 'utf8');
    assert.ok(onDisk.startsWith('---\n'), 'file starts with a front matter fence');
    assert.match(onDisk, /schema_version: "1"/);
    assert.match(onDisk, /kind: "lesson"/);
    assert.match(onDisk, /content_class: "distilled"/);

    const read = service.read(created.meta.id);
    assert.equal(read.meta.title, '沙箱里 node --test 会 EPERM');
    assert.equal(read.meta.kind, 'lesson');
    assert.deepEqual(sourceRefsOf(read.meta), ['conv-2026-10-23-a']);
    assert.deepEqual(read.meta.tags, ['sandbox', 'node']);
    assert.equal(read.meta.eventTime, '2026-10-23T04:00:00.000Z');
    assert.ok(read.body.includes('改为直接运行单个测试文件'));
  });

  test('round-trips quotes, colons and backslashes in the title', () => {
    const title = 'title: with "quotes", a \\ backslash and 中文';
    const created = service.create({
        contentClass: 'distilled', kind: 'fact', title, sourceId: 'conv-x', body: 'body' });
    assert.equal(service.read(created.meta.id).meta.title, title);
  });

  test('lists newest first and deletes', () => {
    const first = service.create({
        contentClass: 'distilled',
      kind: 'fact',
      title: 'first',
      sourceId: 's1',
      body: 'a',
      recordedAt: new Date('2026-10-01T00:00:00Z'),
    });
    const second = service.create({
        contentClass: 'distilled',
      kind: 'fact',
      title: 'second',
      sourceId: 's2',
      body: 'b',
      recordedAt: new Date('2026-10-02T00:00:00Z'),
    });

    assert.deepEqual(
      service.list().map((record) => record.meta.id),
      [second.meta.id, first.meta.id],
    );

    service.remove(first.meta.id);
    assert.throws(() => service.read(first.meta.id), { name: 'NotFoundError' });
    assert.equal(service.list().length, 1);
  });

  test('rejects malformed input instead of writing junk', () => {
    assert.throws(
      () => service.create({
        contentClass: 'distilled', kind: 'experience', title: '  ', sourceId: 's', body: 'b' }),
      { name: 'ValidationError' },
    );
    assert.throws(
      () => service.create({
        contentClass: 'distilled', kind: 'experience', title: 'two\nlines', sourceId: 's', body: 'b' }),
      { name: 'ValidationError' },
    );
    assert.throws(
      () => service.create({
        contentClass: 'distilled', kind: 'experience', title: 't', sourceId: 's', body: '   ' }),
      { name: 'ValidationError' },
    );
    assert.throws(
      () => service.create({
        contentClass: 'distilled', kind: 'nonsense' as never, title: 't', sourceId: 's', body: 'b' }),
      { name: 'ValidationError' },
    );
    assert.throws(() => service.read('../../etc/passwd'), { name: 'ValidationError' });
  });

  test('caps body size', () => {
    assert.throws(
      () => service.create({
        contentClass: 'distilled', kind: 'fact', title: 't', sourceId: 's', body: 'x'.repeat(64 * 1024 + 1) }),
      { name: 'ValidationError' },
    );
    assert.doesNotThrow(() =>
      service.create({
        contentClass: 'distilled', kind: 'fact', title: 't2', sourceId: 's', body: 'x'.repeat(1024) }),
    );
  });

  test('refuses an invalid agent id at construction time', () => {
    assert.throws(() => testService({ root, agentId: 'Agent A' }), { name: 'ValidationError' });
    assert.throws(() => testService({ root, agentId: '../agent_a' }), { name: 'ValidationError' });
    assert.throws(() => testService({ root, agentId: 'a' }), { name: 'ValidationError' });
  });

  test('model context is blocked until the user allows cloud egress', () => {
    const card = service.create({
        contentClass: 'distilled', kind: 'fact', title: 't', sourceId: 's', body: 'secret body' });

    assert.throws(() => service.contextForModel([card.meta.id]), { name: 'PolicyError' });

    setPolicyFlag(root, 'allowCloudContext', true);
    assert.match(service.contextForModel([card.meta.id]), /secret body/);
  });

  test('revoking a permission takes effect on the very next call', () => {
    setPolicyFlag(root, 'allowCloudContext', true);
    const live = testService({ root, agentId: 'agent_a' });
    const card = live.create({
        contentClass: 'distilled', kind: 'fact', title: 't', sourceId: 's', body: 'body' });

    assert.match(live.contextForModel([card.meta.id]), /body/);

    setPolicyFlag(root, 'allowCloudContext', false);
    assert.throws(() => live.contextForModel([card.meta.id]), { name: 'PolicyError' });
  });

  test('raw conversation needs its own switch, not just cloud context', () => {
    const card = service.create({
      kind: 'experience',
      title: '用户原话',
      sourceId: 'conv-raw',
      body: '这里放的是逐字对话',
      contentClass: 'raw',
    });

    setPolicyFlag(root, 'allowCloudContext', true);
    assert.throws(() => service.contextForModel([card.meta.id]), { name: 'PolicyError' });

    setPolicyFlag(root, 'allowRawConversationEgress', true);
    assert.match(service.contextForModel([card.meta.id]), /逐字对话/);
  });

  test('contentClass is mandatory for direct API callers', () => {
    assert.throws(
      () => service.create({ kind: 'fact', title: 't', sourceId: 's', body: 'b' } as never),
      { name: 'ValidationError' },
    );
    assert.throws(
      () =>
        service.create({
          kind: 'fact',
          title: 't',
          sourceId: 's',
          body: 'b',
          contentClass: 'nope' as never,
        }),
      { name: 'ValidationError' },
    );
  });

  test('legacy 4-character ids still scan, index, search and delete', () => {
    const legacy = 'mem-20260101-000000-abcd';
    const text = [
      '---',
      `id: "${legacy}"`,
      'agent_id: "agent_a"',
      'kind: "fact"',
      'title: "legacy card"',
      'source_id: "conv-old"',
      'event_time: null',
      'recorded_at: "2026-01-01T00:00:00.000Z"',
      'tags: []',
      '---',
      '',
      'legacy body mentioning EPERM',
      '',
    ].join('\n');

    service.init();
    writeFileSync(memoryFilePath(root, 'agent_a', legacy), text, 'utf8');

    const listed = service.list();
    assert.equal(listed.length, 1);
    assert.equal(listed[0]!.meta.id, legacy);
    // No classification field on disk: must be treated as raw, not distilled.
    assert.equal(contentClassOf(listed[0]!.meta), 'raw_conversation');

    const index = service.reindex();
    assert.equal(index.entries.length, 1);
    assert.equal(index.entries[0]!.sha256, listed[0]!.digest);

    assert.equal(service.search('EPERM').length, 1);

    setPolicyFlag(root, 'allowCloudContext', true);
    assert.throws(() => service.contextForModel([legacy]), { name: 'PolicyError' });

    service.remove(legacy);
    assert.equal(service.list().length, 0);
  });

  test('id suffixes other than 4 or 6 characters are rejected', () => {
    for (const bad of [
      'mem-20260101-000000-abc',
      'mem-20260101-000000-abcde',
      'mem-20260101-000000-abcdefabcdef',
    ]) {
      assert.throws(() => service.read(bad), { name: 'ValidationError' });
    }
  });

  test('new ids carry a 6-character suffix', () => {
    const card = service.create({
      contentClass: 'distilled',
      kind: 'fact',
      title: 't',
      sourceId: 's',
      body: 'b',
    });
    assert.match(card.meta.id, /-[a-z0-9]{6}$/);
  });

  test('create refuses to write when the store has an integrity issue', () => {
    const card = service.create({
      contentClass: 'distilled',
      kind: 'fact',
      title: 'baseline',
      sourceId: 'c',
      body: 'x',
    });
    const indexPath = agentIndexPath(root, 'agent_a');
    const before = readFileSync(indexPath, 'utf8');

    writeFileSync(
      card.filePath,
      readFileSync(card.filePath, 'utf8').replace('agent_id: "agent_a"', 'agent_id: "agent_b"'),
      'utf8',
    );

    assert.throws(
      () => service.create({ contentClass: 'distilled', kind: 'fact', title: 'new', sourceId: 'c', body: 'y' }),
      { name: 'IntegrityError' },
    );

    assert.equal(readFileSync(indexPath, 'utf8'), before, 'old index must survive');
    const cards = readdirSync(service.store.memoriesDirPath()).filter((name) => name.endsWith('.md'));
    assert.equal(cards.length, 1, 'no new card may be written');
  });

  test('a data-level issue does not block new writes', () => {
    service.create({ contentClass: 'distilled', kind: 'fact', title: 'good', sourceId: 'c', body: 'x' });

    const broken = 'mem-20260101-000000-dead00';
    writeFileSync(memoryFilePath(root, 'agent_a', broken), '---\nid: "nope"\n---\n', 'utf8');

    const created = service.create({
      contentClass: 'distilled',
      kind: 'fact',
      title: 'after broken card',
      sourceId: 'c',
      body: 'y',
    });
    assert.ok(created.meta.id);
  });

  test('a failed index update rolls the new card back', () => {
    service.create({ contentClass: 'distilled', kind: 'fact', title: 'baseline', sourceId: 'c', body: 'x' });
    const memories = service.store.memoriesDirPath();
    const before = readdirSync(memories).filter((name) => name.endsWith('.md')).sort();

    // Make the index target a directory so the atomic rename fails.
    const indexPath = agentIndexPath(root, 'agent_a');
    rmSync(indexPath);
    mkdirSync(indexPath);

    assert.throws(
      () => service.create({ contentClass: 'distilled', kind: 'fact', title: 'doomed', sourceId: 'c', body: 'z' }),
      (error: NodeJS.ErrnoException) => error.code === 'EPERM' || error.code === 'EISDIR',
    );

    const after = readdirSync(memories).filter((name) => name.endsWith('.md')).sort();
    assert.deepEqual(after, before, 'the new card must be rolled back');
  });

  test('remove refuses when the store has an integrity issue', () => {
    const card = service.create({
      contentClass: 'distilled',
      kind: 'fact',
      title: 'baseline',
      sourceId: 'c',
      body: 'x',
    });
    writeFileSync(
      card.filePath,
      readFileSync(card.filePath, 'utf8').replace('agent_id: "agent_a"', 'agent_id: "agent_b"'),
      'utf8',
    );

    assert.throws(() => service.remove(card.meta.id), { name: 'IntegrityError' });
    assert.equal(existsSync(card.filePath), true, 'the card must still be on disk');
  });

  test('memory root defaults outside the working tree', () => {
    const previous = process.env.AGENT_MEMORY_ROOT;
    delete process.env.AGENT_MEMORY_ROOT;
    try {
      const defaultService = testService({ agentId: 'agent_a' });
      assert.equal(defaultService.root.toLowerCase().includes('agentmemory'), true);
    } finally {
      if (previous !== undefined) process.env.AGENT_MEMORY_ROOT = previous;
    }
  });
});

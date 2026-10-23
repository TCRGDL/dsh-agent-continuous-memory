import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, beforeEach, describe, test } from 'node:test';
import { MemoryService } from '../src/core/memory-service.ts';
import { MEMORY_ID_RE, setPolicyFlag } from '../src/core/access-policy.ts';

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
    service = new MemoryService({ root, agentId: 'agent_a' });
  });

  test('creates a Markdown card with front matter and reads it back', () => {
    const created = service.create({
      kind: 'lesson',
      title: '沙箱里 node --test 会 EPERM',
      sourceId: 'conv-2026-10-23-a',
      body: 'Node 的测试运行器给每个文件开子进程，管道 stdio 在受限沙箱里会失败。\n改为直接运行单个测试文件。',
      tags: ['sandbox', 'node'],
      eventTime: '2026-10-23T12:00:00+08:00',
    });

    assert.match(created.meta.id, MEMORY_ID_RE);
    assert.equal(created.meta.agentId, 'agent_a');
    assert.equal(created.meta.containsRawConversation, false);

    const onDisk = readFileSync(created.filePath, 'utf8');
    assert.ok(onDisk.startsWith('---\n'), 'file starts with a front matter fence');
    assert.match(onDisk, /kind: "lesson"/);
    assert.match(onDisk, /contains_raw_conversation: false/);

    const read = service.read(created.meta.id);
    assert.equal(read.meta.title, '沙箱里 node --test 会 EPERM');
    assert.equal(read.meta.kind, 'lesson');
    assert.equal(read.meta.sourceId, 'conv-2026-10-23-a');
    assert.deepEqual(read.meta.tags, ['sandbox', 'node']);
    assert.equal(read.meta.eventTime, '2026-10-23T04:00:00.000Z');
    assert.ok(read.body.includes('改为直接运行单个测试文件'));
  });

  test('round-trips quotes, colons and backslashes in the title', () => {
    const title = 'title: with "quotes", a \\ backslash and 中文';
    const created = service.create({ kind: 'fact', title, sourceId: 'conv-x', body: 'body' });
    assert.equal(service.read(created.meta.id).meta.title, title);
  });

  test('lists newest first and deletes', () => {
    const first = service.create({
      kind: 'fact',
      title: 'first',
      sourceId: 's1',
      body: 'a',
      recordedAt: new Date('2026-10-01T00:00:00Z'),
    });
    const second = service.create({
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
      () => service.create({ kind: 'experience', title: '  ', sourceId: 's', body: 'b' }),
      { name: 'ValidationError' },
    );
    assert.throws(
      () => service.create({ kind: 'experience', title: 'two\nlines', sourceId: 's', body: 'b' }),
      { name: 'ValidationError' },
    );
    assert.throws(
      () => service.create({ kind: 'experience', title: 't', sourceId: 's', body: '   ' }),
      { name: 'ValidationError' },
    );
    assert.throws(
      () => service.create({ kind: 'nonsense' as never, title: 't', sourceId: 's', body: 'b' }),
      { name: 'ValidationError' },
    );
    assert.throws(() => service.read('../../etc/passwd'), { name: 'ValidationError' });
  });

  test('caps body size', () => {
    assert.throws(
      () => service.create({ kind: 'fact', title: 't', sourceId: 's', body: 'x'.repeat(64 * 1024 + 1) }),
      { name: 'ValidationError' },
    );
    assert.doesNotThrow(() =>
      service.create({ kind: 'fact', title: 't2', sourceId: 's', body: 'x'.repeat(1024) }),
    );
  });

  test('refuses an invalid agent id at construction time', () => {
    assert.throws(() => new MemoryService({ root, agentId: 'Agent A' }), { name: 'ValidationError' });
    assert.throws(() => new MemoryService({ root, agentId: '../agent_a' }), { name: 'ValidationError' });
    assert.throws(() => new MemoryService({ root, agentId: 'a' }), { name: 'ValidationError' });
  });

  test('model context is blocked until the user allows cloud egress', () => {
    const card = service.create({ kind: 'fact', title: 't', sourceId: 's', body: 'secret body' });

    assert.throws(() => service.contextForModel([card.meta.id]), { name: 'PolicyError' });

    setPolicyFlag(root, 'allowCloudContext', true);
    assert.match(service.contextForModel([card.meta.id]), /secret body/);
  });

  test('revoking a permission takes effect on the very next call', () => {
    setPolicyFlag(root, 'allowCloudContext', true);
    const live = new MemoryService({ root, agentId: 'agent_a' });
    const card = live.create({ kind: 'fact', title: 't', sourceId: 's', body: 'body' });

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
      rawConversation: true,
    });

    setPolicyFlag(root, 'allowCloudContext', true);
    assert.throws(() => service.contextForModel([card.meta.id]), { name: 'PolicyError' });

    setPolicyFlag(root, 'allowRawConversationEgress', true);
    assert.match(service.contextForModel([card.meta.id]), /逐字对话/);
  });

  test('memory root defaults outside the working tree', () => {
    const previous = process.env.AGENT_MEMORY_ROOT;
    delete process.env.AGENT_MEMORY_ROOT;
    try {
      const defaultService = new MemoryService({ agentId: 'agent_a' });
      assert.equal(defaultService.root.toLowerCase().includes('agentmemory'), true);
    } finally {
      if (previous !== undefined) process.env.AGENT_MEMORY_ROOT = previous;
    }
  });
});

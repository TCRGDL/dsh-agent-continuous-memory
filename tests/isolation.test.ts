import assert from 'node:assert/strict';
import {
  existsSync,
  linkSync,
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
import { isInside, setPolicyFlag } from '../src/core/access-policy.ts';
import { agentDir, agentMemoriesDir, memoryFilePath } from '../src/core/paths.ts';
import { rebuildIndex } from '../src/indexing/indexer.ts';

const roots: string[] = [];

function tempRoot(): string {
  const dir = mkdtempSync(join(tmpdir(), 'acm-isolation-'));
  roots.push(dir);
  return dir;
}

after(() => {
  for (const dir of roots) rmSync(dir, { recursive: true, force: true });
});

describe('agent isolation', () => {
  test('agent B cannot read a memory id that belongs to agent A', () => {
    const root = tempRoot();
    const a = new MemoryService({ root, agentId: 'agent_a' });
    const b = new MemoryService({ root, agentId: 'agent_b' });

    const card = a.create({
        contentClass: 'distilled', kind: 'lesson', title: 'A only', sourceId: 'conv-a', body: 'secret' });

    assert.throws(() => b.read(card.meta.id), { name: 'NotFoundError' });
    assert.deepEqual(b.list(), []);
    assert.equal(a.read(card.meta.id).body, 'secret');
  });

  test('path traversal in a memory id is rejected before hitting the filesystem', () => {
    const root = tempRoot();
    const b = new MemoryService({ root, agentId: 'agent_b' });
    const evilIds = [
      '../agent_a/memories/mem-20260101-000000-abcd',
      '..\\agent_a',
      '/etc/passwd',
      'mem-20260101-000000-abcd/../x',
    ];
    for (const evil of evilIds) {
      assert.throws(() => b.read(evil), { name: 'ValidationError' });
    }
  });

  test('a file copied into B directory that claims to belong to A is rejected as tampering', () => {
    const root = tempRoot();
    const a = new MemoryService({ root, agentId: 'agent_a' });
    const b = new MemoryService({ root, agentId: 'agent_b' });

    const card = a.create({
        contentClass: 'distilled', kind: 'fact', title: 'A card', sourceId: 'conv-a', body: 'x' });
    const stolen = readFileSync(card.filePath, 'utf8');

    b.init();
    writeFileSync(memoryFilePath(root, 'agent_b', 'mem-20260101-000000-ffff00'), stolen, 'utf8');

    assert.throws(() => b.read('mem-20260101-000000-ffff00'), { name: 'UntrustedFileError' });
  });

  test('each agent resolves to its own directory, and paths stay inside it', () => {
    const root = tempRoot();
    const aDir = agentMemoriesDir(root, 'agent_a');
    const bDir = agentMemoriesDir(root, 'agent_b');
    assert.notEqual(aDir, bDir);
    assert.ok(isInside(join(root, 'agents', 'agent_a'), aDir));
    assert.ok(!isInside(join(root, 'agents', 'agent_a'), bDir));

    mkdirSync(aDir, { recursive: true });
    assert.ok(isInside(aDir, memoryFilePath(root, 'agent_a', 'mem-20260101-000000-aaaa00')));
  });

  test('a linked agent directory is refused instead of crossing into another agent', (t) => {
    const root = tempRoot();
    const b = new MemoryService({ root, agentId: 'agent_b' });
    const card = b.create({
        contentClass: 'distilled', kind: 'fact', title: 'B only', sourceId: 'c', body: 'secret' });

    rmSync(agentDir(root, 'agent_a'), { recursive: true, force: true });
    try {
      symlinkSync(
        agentDir(root, 'agent_b'),
        agentDir(root, 'agent_a'),
        process.platform === 'win32' ? 'junction' : 'dir',
      );
    } catch {
      return t.skip('cannot create directory links here');
    }

    const a = new MemoryService({ root, agentId: 'agent_a' });
    assert.throws(() => a.remove(card.meta.id), { name: 'SecurityError' });
    assert.throws(() => a.list(), { name: 'SecurityError' });
    assert.throws(() => a.create({
        contentClass: 'distilled', kind: 'fact', title: 'x', sourceId: 'c', body: 'y' }), {
      name: 'SecurityError',
    });

    assert.equal(existsSync(card.filePath), true, 'B memory must survive');
    assert.equal(b.list().length, 1);
  });

  test('a foreign file hard-linked into the agent directory is refused', (t) => {
    const root = tempRoot();
    const b = new MemoryService({ root, agentId: 'agent_b' });
    const card = b.create({
        contentClass: 'distilled', kind: 'fact', title: 'B only', sourceId: 'c', body: 'secret' });
    const a = new MemoryService({ root, agentId: 'agent_a' });
    a.init();

    const planted = memoryFilePath(root, 'agent_a', 'mem-20260101-000000-aaaa00');
    try {
      linkSync(card.filePath, planted);
    } catch {
      return t.skip('cannot create hard links here');
    }

    assert.throws(() => a.read('mem-20260101-000000-aaaa00'), { name: 'UntrustedFileError' });
    assert.equal(a.list().length, 0, 'a foreign file must not appear in A list');
  });

  test('cross-agent sharing stays closed until the user enables it', () => {
    const root = tempRoot();
    const a = new MemoryService({ root, agentId: 'agent_a' });
    assert.throws(() => a.assertCanShare(), { name: 'PolicyError' });

    setPolicyFlag(root, 'allowCrossAgentShare', true);
    assert.doesNotThrow(() => a.assertCanShare());
  });

  test('a file whose name disagrees with its front matter id is reported, not indexed', () => {
    const root = tempRoot();
    const a = new MemoryService({ root, agentId: 'agent_a' });
    const card = a.create({
        contentClass: 'distilled', kind: 'fact', title: 'real', sourceId: 'c', body: 'x' });

    const renamed = 'mem-20260101-000000-beef00';
    writeFileSync(memoryFilePath(root, 'agent_a', renamed), readFileSync(card.filePath, 'utf8'), 'utf8');

    const scan = a.store.scan();
    assert.equal(scan.records.length, 1);
    assert.equal(scan.issues.length, 1);
    assert.match(scan.issues[0]!.reason, /does not match filename/);
    assert.equal(a.diagnostics().length, 1);

    rebuildIndex(a.store);
    assert.equal(a.reindex().entries.length, 1);
    assert.equal(a.reindex().entries[0]!.id, card.meta.id);
  });
});

import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, describe, test } from 'node:test';
import { AgentLock } from '../src/core/lock.ts';
import { MemoryService } from '../src/core/memory-service.ts';
import { readIndexState } from '../src/indexing/index-v2.ts';
import { readJournalFileAny } from '../src/storage/deletion-journal-v2.ts';
import { testService } from '../support/service-fixture.ts';
import { testFsOps } from '../support/fsops-fixture.ts';
import type { FsOpsV1b } from '../src/core/fsops.ts';

const dirs: string[] = [];
function temp(): string {
  const dir = mkdtempSync(join(tmpdir(), 'acm-index-upgrade-'));
  dirs.push(dir);
  return dir;
}
after(() => {
  for (const dir of dirs) rmSync(dir, { recursive: true, force: true });
});

for (const kind of ['missing', 'v1'] as const) {
  test(`Index ${kind} is upgraded to v2 before quarantine rename`, () => {
    const root = temp();
    const base = testService({ root, agentId: 'agent_a' });
    base.init();
    const card = base.create({ contentClass: 'distilled', kind: 'event', title: 'x', body: 'x' });
    const indexPath = join(root, 'agents', 'agent_a', 'index.json');
    if (kind === 'missing') {
      rmSync(indexPath);
    } else {
      const v2 = JSON.parse(readFileSync(indexPath, 'utf8'));
      writeFileSync(
        indexPath,
        JSON.stringify({
          version: 1,
          agentId: 'agent_a',
          generatedAt: v2.generatedAt,
          entries: v2.entries,
        }),
      );
    }
    let sawUpgraded = false;
    const ops: FsOpsV1b = {
      ...testFsOps,
      checkpoint: (name: string) => {
        if (name !== 'deletion:quarantine-renamed') return;
        const state = readIndexState(base.store);
        assert.equal(state.kind, 'v2');
        if (state.kind === 'v2') {
          assert.equal(state.value.deletion_commit_seq, 0);
          assert.equal(state.value.last_committed_transaction_id, null);
        }
        sawUpgraded = true;
        throw new Error('stop at quarantine checkpoint');
      },
    };
    const lock = AgentLock.acquire(root);
    try {
      assert.throws(
        () => new MemoryService({ root, agentId: 'agent_a', lock, fsOps: ops }).remove(card.meta.id),
      );
    } finally {
      lock.release();
    }
    assert.equal(sawUpgraded, true);
    assert.equal(existsSync(card.filePath), false);
    assert.equal(readIndexState(base.store).kind, 'v2');
    const journal = readJournalFileAny(
      join(root, 'agents', 'agent_a', 'deletion-journal.json'),
      'agent_a',
      base.store.fsOps,
    );
    assert.equal(journal?.kind, 'v2');
    if (journal?.kind === 'v2') assert.equal(journal.value.records[0]?.phase, 'prepared');
  
for (const kind of ['missing', 'v1'] as const) {
  test(`global preflight failure leaves Index ${kind} untouched`, () => {
    const root = temp();
    const a = testService({ root, agentId: 'agent_a' });
    a.init();
    const b = testService({ root, agentId: 'agent_b' });
    b.init();
    const card = a.create({ contentClass: 'distilled', kind: 'event', title: 'x', body: 'x' });
    const indexPath = join(root, 'agents', 'agent_a', 'index.json');
    let before = Buffer.alloc(0);
    if (kind === 'missing') {
      rmSync(indexPath);
    } else {
      const v2 = JSON.parse(readFileSync(indexPath, 'utf8'));
      writeFileSync(indexPath, JSON.stringify({ version: 1, agentId: 'agent_a', generatedAt: v2.generatedAt, entries: v2.entries }));
      before = readFileSync(indexPath);
    }
    mkdirSync(join(root, 'agents', 'agent_b', 'quarantine'), { recursive: true });
    writeFileSync(join(root, 'agents', 'agent_b', 'quarantine', 'junk.md'), 'x');
    const cardBefore = readFileSync(card.filePath);
    assert.throws(() => a.remove(card.meta.id));
    if (kind === 'missing') assert.equal(existsSync(indexPath), false);
    else assert.deepEqual(readFileSync(indexPath), before);
    assert.deepEqual(readFileSync(card.filePath), cardBefore);
    assert.equal(existsSync(join(root, 'agents', 'agent_a', 'deletion-journal.json')), false);
    assert.equal(existsSync(join(root, 'agents', 'agent_a', 'deletion-active.json')), false);
    assert.equal(existsSync(join(root, 'tombstones.jsonl')), false);
  });
}
});
}

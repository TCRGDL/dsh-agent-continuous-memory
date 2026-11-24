import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, describe, test } from 'node:test';
import { testService } from '../support/service-fixture.ts';
import { nodeFsOps } from '../src/core/fsops.ts';
import { readJournalFileAny } from '../src/storage/deletion-journal-v2.ts';

const dirs: string[] = [];
function temp(): string {
  const dir = mkdtempSync(join(tmpdir(), 'acm-del-dur-'));
  dirs.push(dir);
  return dir;
}
after(() => {
  for (const dir of dirs) rmSync(dir, { recursive: true, force: true });
});

describe('file_fsync_only deletion boundary', () => {
  test('stops at index_committed with Q/J/M and tombstone preserved', () => {
    const root = temp();
    const unsupported = {
      ...nodeFsOps,
      durability: () => ({ fileFsync: true as const, dirSync: 'unsupported' as const, platform: 'win32' as const }),
    };
    const service = testService({ root, agentId: 'agent_a', fsOps: unsupported });
    service.init();
    const card = service.create({ contentClass: 'distilled', kind: 'event', title: 'x', body: 'x' });
    assert.throws(() => service.remove(card.meta.id), { code: 'DURABILITY_LIMITED' });
    const journal = readJournalFileAny(
      join(root, 'agents', 'agent_a', 'deletion-journal.json'),
      'agent_a',
      unsupported,
    );
    assert.equal(journal?.kind, 'v2');
    if (journal?.kind === 'v2') {
      const record = journal.value.records[0]!;
      assert.equal(record.phase, 'index_committed');
      assert.equal(record.durability, 'file_fsync_only');
      assert.notEqual(record.tombstone_at, null);
      assert.notEqual(record.tombstone_sha256, null);
    }
    assert.equal(existsSync(card.filePath), false);
    assert.equal(existsSync(join(root, 'agents', 'agent_a', 'deletion-active.json')), true);
    assert.equal(existsSync(join(root, 'tombstones.jsonl')), true);
  });
});

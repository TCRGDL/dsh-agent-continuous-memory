import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, describe, test } from 'node:test';
import { AgentLock } from '../src/core/lock.ts';
import { testService } from '../support/service-fixture.ts';
import {
  DELETION_JOURNAL_MAX_BYTES,
  emptyJournalV2,
  parseJournalV2,
  readJournalFile,
  serializeJournalV2,
  writeJournalV2,
} from '../src/storage/deletion-journal-v2.ts';
import type { JournalV2, JournalV2Record } from '../src/storage/deletion-journal-v2.ts';

const dirs: string[] = [];
function temp(): string {
  const dir = mkdtempSync(join(tmpdir(), 'acm-journal-v2-'));
  dirs.push(dir);
  return dir;
}
after(() => {
  for (const dir of dirs) rmSync(dir, { recursive: true, force: true });
});

function record(overrides: Partial<JournalV2Record> = {}): JournalV2Record {
  return {
    txid: 'del-m6x0abc-1a2b3c4d',
    marker_nonce: '0123456789abcdef',
    agent_id: 'agent_a',
    memory_id: 'mem-20261116-000000-abcdef',
    original_name: 'mem-20261116-000000-abcdef.md',
    quarantine_name: 'mem-20261116-000000-abcdef.del-m6x0abc-1a2b3c4d.md',
    dev: '123456',
    ino: '987654',
    source_bytes: 912,
    source_sha256: '0'.repeat(64),
    source_persona_id: 'main',
    phase: 'prepared',
    deletion_commit_seq: null,
    prepared_at: '2026-11-16T00:00:00.000Z',
    quarantined_at: null,
    index_committed_at: null,
    tombstone_at: null,
    tombstone_sha256: null,
    durability: 'dir_sync',
    ...overrides,
  };
}

function envelope(records: JournalV2Record[] = []): JournalV2 {
  return {
    format: 'agentmemory-deletion-journal',
    format_version: 2,
    agent_id: 'agent_a',
    records,
  };
}

describe('deletion journal v2', () => {
  test('parses empty and single-record prepared envelopes', () => {
    assert.deepEqual(parseJournalV2(serializeJournalV2(envelope()), 'agent_a'), envelope());
    const parsed = parseJournalV2(serializeJournalV2(envelope([record()])), 'agent_a');
    assert.equal(parsed.records[0]?.phase, 'prepared');
    assert.equal(parsed.records[0]?.deletion_commit_seq, null);
  });

  test('rejects schema, phase and identity violations', () => {
    const bad = [
      serializeJournalV2({ ...envelope(), format_version: 1 as unknown as 2 }),
      serializeJournalV2({ ...envelope(), records: [record(), record()] }),
      serializeJournalV2(envelope([record({ phase: 'index_committed' })])),
      serializeJournalV2(envelope([record({ agent_id: 'agent_b' })])),
      serializeJournalV2(envelope([record({ original_name: 'x.md' })])),
      serializeJournalV2(envelope([record({ dev: '01' })])),
      serializeJournalV2(envelope([record({ marker_nonce: 'x' })])),
      serializeJournalV2(envelope([record({ unknown: true } as Partial<JournalV2Record>)])),
      serializeJournalV2(envelope([record({ prepared_at: 'not-utc' })])),
      serializeJournalV2(envelope([record({ durability: 'bogus' as 'dir_sync' })])),
    ];
    for (const text of bad) assert.throws(() => parseJournalV2(text, 'agent_a'));
    assert.throws(() => parseJournalV2('[]', 'agent_a'));
    assert.throws(() => parseJournalV2('{"format":"agentmemory-deletion-journal"}', 'agent_a'));
  });

  test('rejects duplicate JSON keys and over-limit input', () => {
    const text = serializeJournalV2(envelope([record()])).replace(
      '"format_version": 2',
      '"format_version": 2,\n  "format_version": 2',
    );
    assert.throws(() => parseJournalV2(text, 'agent_a'));
    assert.throws(() => parseJournalV2('x'.repeat(DELETION_JOURNAL_MAX_BYTES + 1), 'agent_a'));
  });

  test('atomic write/readback round-trips through the store', () => {
    const root = temp();
    const service = testService({ root, agentId: 'agent_a' });
    service.init();
    const lock = AgentLock.acquire(root);
    try {
      const path = join(root, 'agents', 'agent_a', 'deletion-journal.json');
      writeJournalV2(service.store, envelope([record()]), path);
      assert.deepEqual(readJournalFile(path, 'agent_a', service.store.fsOps), envelope([record()]));
    } finally {
      lock.release();
    }
  });

  test('empty journal helper is a v2 envelope', () => {
    assert.deepEqual(emptyJournalV2('agent_a'), envelope());
  });
});

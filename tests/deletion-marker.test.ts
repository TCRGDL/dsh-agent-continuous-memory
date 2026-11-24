import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, describe, test } from 'node:test';
import { AgentLock } from '../src/core/lock.ts';
import { testService } from '../support/service-fixture.ts';
import {
  ACTIVE_MARKER_MAX_BYTES,
  parseDeletionMarker,
  readDeletionMarker,
  serializeDeletionMarker,
  writeDeletionMarker,
} from '../src/storage/deletion-marker.ts';
import type { DeletionMarker } from '../src/storage/deletion-marker.ts';

const dirs: string[] = [];
function temp(): string {
  const dir = mkdtempSync(join(tmpdir(), 'acm-marker-'));
  dirs.push(dir);
  return dir;
}
after(() => {
  for (const dir of dirs) rmSync(dir, { recursive: true, force: true });
});

const marker: DeletionMarker = {
  format: 'agentmemory-deletion-active',
  format_version: 1,
  agent_id: 'agent_a',
  txid: 'del-m6x0abc-1a2b3c4d',
  phase: 'prepared',
  nonce: '0123456789abcdef',
  updated_at: '2026-11-16T00:00:00.000Z',
};

describe('active deletion marker', () => {
  test('parses a strict marker', () => {
    assert.deepEqual(parseDeletionMarker(serializeDeletionMarker(marker), 'agent_a'), marker);
  });

  test('rejects schema and identity violations', () => {
    const bad = [
      { ...marker, format_version: 2 },
      { ...marker, agent_id: 'agent_b' },
      { ...marker, txid: 'bad' },
      { ...marker, phase: 'complete' },
      { ...marker, nonce: 'x' },
      { ...marker, updated_at: 'no' },
      { ...marker, extra: true },
    ];
    for (const value of bad) {
      assert.throws(() => parseDeletionMarker(JSON.stringify(value), 'agent_a'));
    }
    assert.throws(() => parseDeletionMarker('[]', 'agent_a'));
    assert.throws(() => parseDeletionMarker('x'.repeat(ACTIVE_MARKER_MAX_BYTES + 1), 'agent_a'));
    assert.throws(() =>
      parseDeletionMarker(
        serializeDeletionMarker(marker).replace('"txid"', '"txid":"x","txid"'),
        'agent_a',
      ),
    );
  });

  test('atomic write/readback round-trips', () => {
    const root = temp();
    const service = testService({ root, agentId: 'agent_a' });
    service.init();
    const lock = AgentLock.acquire(root);
    try {
      const path = join(root, 'agents', 'agent_a', 'deletion-active.json');
      writeDeletionMarker(service.store, path, marker);
      assert.deepEqual(readDeletionMarker(path, 'agent_a', service.store.fsOps), marker);
    } finally {
      lock.release();
    }
  });
});

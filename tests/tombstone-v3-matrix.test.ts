import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, describe, test } from 'node:test';
import { AgentLock } from '../src/core/lock.ts';
import { createRootBackup } from '../src/backup/create.ts';
import { createAgentExport } from '../src/backup/export.ts';
import { verifyArchive } from '../src/backup/verify.ts';
import { readStoredZip } from '../src/backup/archive.ts';
import { createZip } from '../src/review/zip.ts';
import { sha256 } from '../src/core/hash.ts';
import { nodeFsOps, type FsOpsV1b } from '../src/core/fsops.ts';
import { parseTombstoneLedger, TombstoneLedgerError } from '../src/storage/tombstone-ledger.ts';
import { testService } from '../support/service-fixture.ts';
import { testFsOps } from '../support/fsops-fixture.ts';

const dirs: string[] = [];
const temp = () => {
  const dir = mkdtempSync(join(tmpdir(), 'acm-1b2-matrix-'));
  dirs.push(dir);
  return dir;
};
after(() => {
  for (const dir of dirs) rmSync(dir, { recursive: true, force: true });
});

const line = (agent = 'agent_a', memory = 'mem-20261116-000000-abcdef', txid = 'del-m6x0abc-1a2b3c4d', seq = 1) =>
  JSON.stringify({
    format: 'agentmemory-tombstone',
    format_version: 1,
    agent_id: agent,
    memory_id: memory,
    txid,
    deletion_commit_seq: seq,
    deleted_at: '2026-11-16T00:00:00.000Z',
    source_sha256: '0'.repeat(64),
    source_bytes: 912,
    source_persona_id: 'main',
  }) + '\n';

function entries(file: string): Array<{ name: string; data: Buffer }> {
  return readStoredZip(readFileSync(file)).entries.map((entry) => ({ name: entry.name, data: entry.data }));
}

function mutate(file: string, changes: (map: Map<string, Buffer>) => void): Buffer {
  const map = new Map(entries(file).map((entry) => [entry.name, entry.data]));
  changes(map);
  return createZip([...map].map(([name, data]) => ({ name, data })));
}

function backupWith(ledger: string | null): { root: string; out: string } {
  const root = temp();
  const service = testService({ root, agentId: 'agent_a' });
  service.init();
  service.create({ contentClass: 'distilled', kind: 'event', title: 'card', body: 'body' });
  if (ledger !== null) writeFileSync(join(root, 'tombstones.jsonl'), ledger);
  const out = join(temp(), 'backup.zip');
  const lock = AgentLock.acquire(root);
  try {
    createRootBackup({ root, outputPath: out, lock });
  } finally {
    lock.release();
  }
  return { root, out };
}

describe('stage 1b-2 acceptance matrix', () => {
  test('parser_seq_and_cross_agent_uniqueness_boundaries', () => {
    // duplicate memory, different txid
    assert.throws(
      () => parseTombstoneLedger(Buffer.from(line() + line('agent_a', 'mem-20261116-000000-abcdef', 'del-m6x0abd-1a2b3c4e', 2))),
      TombstoneLedgerError,
    );
    // cross-agent duplicate txid: second line must preserve per-agent seq 1
    assert.throws(
      () => parseTombstoneLedger(Buffer.from(line() + line('agent_b', 'mem-20261116-000000-bcdef0', 'del-m6x0abc-1a2b3c4d', 1))),
      TombstoneLedgerError,
    );
    // seq backwards and duplicate within one Agent
    assert.throws(
      () => parseTombstoneLedger(Buffer.from(line('agent_a', 'mem-a', 'del-1-00000001', 2))),
      TombstoneLedgerError,
    );
    assert.throws(
      () => parseTombstoneLedger(
        Buffer.from(
          line('agent_a', 'mem-a', 'del-1-00000001', 1) +
            line('agent_a', 'mem-b', 'del-1-00000002', 1),
        ),
      ),
      TombstoneLedgerError,
    );
    // exactly 16 MiB is accepted only if it is valid JSONL; use a padded unknown field to stay bounded
    const base = line().slice(0, -1);
    const padded = `${base},"x":"${'y'.repeat(16 * 1024 * 1024 - Buffer.byteLength(base) - 8)}"}\n`;
    assert.throws(() => parseTombstoneLedger(Buffer.from(padded)), TombstoneLedgerError);
  });

  test('backup_v3_verifier_rejects_undeclared_agent_unknown_field_and_missing_payload', () => {
    const { out } = backupWith(line());
    const undeclared = Buffer.from(
      line('agent_b', 'mem-20261116-000000-bcdef0', 'del-m6x0abd-1a2b3c4e', 1),
      'utf8',
    );
    const tampered = mutate(out, (map) => {
      map.set('snapshot/tombstones.jsonl', undeclared);
      const manifest = JSON.parse(map.get('manifest.json')!.toString('utf8')) as Record<string, unknown>;
      const ledger = manifest['deletion_ledger'] as Record<string, unknown>;
      ledger['bytes'] = undeclared.length;
      ledger['sha256'] = sha256(undeclared);
      for (const file of manifest['files'] as Array<Record<string, unknown>>) {
        if (file['path'] === 'snapshot/tombstones.jsonl') {
          file['bytes'] = undeclared.length;
          file['sha256'] = sha256(undeclared);
        }
      }
      map.set('manifest.json', Buffer.from(JSON.stringify(manifest), 'utf8'));
    });
    assert.equal(verifyArchive(tampered, 'agentmemory-backup').valid, false);

    const unknown = mutate(out, (map) => {
      const manifest = JSON.parse(map.get('manifest.json')!.toString('utf8')) as Record<string, unknown>;
      manifest['unexpected'] = true;
      map.set('manifest.json', Buffer.from(JSON.stringify(manifest), 'utf8'));
    });
    assert.equal(verifyArchive(unknown, 'agentmemory-backup').valid, false);

    const missing = mutate(out, (map) => map.delete('snapshot/tombstones.jsonl'));
    assert.equal(verifyArchive(missing, 'agentmemory-backup').valid, false);
    const extra = mutate(out, (map) => map.set('snapshot/extra.json', Buffer.from('{}')));
    assert.equal(verifyArchive(extra, 'agentmemory-backup').valid, false);
  });

  test('backup_v3_verifier_rejects_bad_jsonl_integration', () => {
    const { out } = backupWith(line());
    const bad = mutate(out, (map) => {
      map.set('snapshot/tombstones.jsonl', Buffer.from('{not-json}\n'));
      const manifest = JSON.parse(map.get('manifest.json')!.toString('utf8')) as Record<string, unknown>;
      const ledger = manifest['deletion_ledger'] as Record<string, unknown>;
      ledger['bytes'] = 10;
      ledger['sha256'] = sha256(Buffer.from('{not-json}\n'));
      for (const file of manifest['files'] as Array<Record<string, unknown>>) {
        if (file['path'] === 'snapshot/tombstones.jsonl') {
          file['bytes'] = 10;
          file['sha256'] = sha256(Buffer.from('{not-json}\n'));
        }
      }
      map.set('manifest.json', Buffer.from(JSON.stringify(manifest), 'utf8'));
    });
    assert.equal(verifyArchive(bad, 'agentmemory-backup').valid, false);
  });

  test('export_v3_other_agent_pending_does_not_block_source_export', () => {
    const root = temp();
    const service = testService({ root, agentId: 'agent_a' });
    service.init();
    service.create({ contentClass: 'distilled', kind: 'event', title: 'card', body: 'body' });
    writeFileSync(join(root, 'tombstones.jsonl'), line());
    const other = join(root, 'agents', 'agent_b');
    testService({ root, agentId: 'agent_b' }).init();
    writeFileSync(join(other, 'deletion-journal.json'), JSON.stringify([
      {
        txid: 'del-b-00000001',
        memoryId: 'mem-20261116-000000-bcdef0',
        originalName: 'mem-20261116-000000-bcdef0.md',
        quarantineName: 'x.md',
        dev: '1',
        ino: '2',
        phase: 'staged',
        stagedAt: '2026-11-16T00:00:00.000Z',
      },
    ]));
    const out = join(temp(), 'export.zip');
    const manifest = createAgentExport({ root, agentId: 'agent_a', outputPath: out });
    assert.equal(manifest.format_version, 3);
    assert.equal(verifyArchive(readFileSync(out), 'agentmemory-export').valid, true);
  });

  test('backup_v3_creator_rejects_active_marker_and_oversized_ledger', () => {
    const root = temp();
    const service = testService({ root, agentId: 'agent_a' });
    service.init();
    service.create({ contentClass: 'distilled', kind: 'event', title: 'card', body: 'body' });
    writeFileSync(join(root, 'agents', 'agent_a', 'deletion-active.json'), '{}');
    const lock = AgentLock.acquire(root);
    try {
      assert.throws(
        () => createRootBackup({ root, outputPath: join(temp(), 'b.zip'), lock }),
        { name: 'IntegrityError' },
      );
    } finally {
      lock.release();
    }
    rmSync(join(root, 'agents', 'agent_a', 'deletion-active.json'));
    writeFileSync(join(root, 'tombstones.jsonl'), Buffer.alloc(16 * 1024 * 1024 + 1));
    const lock2 = AgentLock.acquire(root);
    try {
      assert.throws(
        () => createRootBackup({ root, outputPath: join(temp(), 'b2.zip'), lock: lock2 }),
        { name: 'TombstoneLedgerError' },
      );
    } finally {
      lock2.release();
    }
  });

  test('backup_v3_dir_sync_manifest_and_zero_byte_existing_ledger', () => {
    const root = temp();
    const service = testService({ root, agentId: 'agent_a' });
    service.init();
    service.create({ contentClass: 'distilled', kind: 'event', title: 'card', body: 'body' });
    writeFileSync(join(root, 'tombstones.jsonl'), '');
    const out = join(temp(), 'b.zip');
    const lock = AgentLock.acquire(root);
    try {
      const manifest = createRootBackup({ root, outputPath: out, lock, fsOps: testFsOps });
      assert.equal(manifest.deletion_ledger.status, 'included');
      if (manifest.deletion_ledger.status === 'included') {
        assert.equal(manifest.deletion_ledger.ledger_durability, 'dir_sync');
      }
      assert.equal(verifyArchive(readFileSync(out), 'agentmemory-backup').valid, true);
    } finally {
      lock.release();
    }
  });

  test('export_v3_interleaved_ledger_keeps_only_a_raw_lines', () => {
    const root = temp();
    const service = testService({ root, agentId: 'agent_a' });
    service.init();
    service.create({ contentClass: 'distilled', kind: 'event', title: 'card', body: 'body' });
    const a1 = line('agent_a', 'mem-20261116-000000-abcdef', 'del-m6x0abc-1a2b3c4d', 1);
    const b1 = line('agent_b', 'mem-20261116-000000-bcdef0', 'del-m6x0abd-1a2b3c4e', 1);
    const a2 = line('agent_a', 'mem-20261116-000000-cdef01', 'del-m6x0abe-1a2b3c4f', 2);
    writeFileSync(join(root, 'tombstones.jsonl'), a1 + b1 + a2);
    const out = join(temp(), 'e.zip');
    createAgentExport({ root, agentId: 'agent_a', outputPath: out });
    assert.equal(entries(out).find((e) => e.name === 'tombstones.jsonl')!.data.toString('utf8'), a1 + a2);
  });

  test('export_v3_source_active_marker_blocks', () => {
    const root = temp();
    const service = testService({ root, agentId: 'agent_a' });
    service.init();
    service.create({ contentClass: 'distilled', kind: 'event', title: 'card', body: 'body' });
    writeFileSync(join(root, 'agents', 'agent_a', 'deletion-active.json'), '{}');
    assert.throws(
      () => createAgentExport({ root, agentId: 'agent_a', outputPath: join(temp(), 'e.zip') }),
      { name: 'IntegrityError' },
    );
  });
  test('backup_v3_multi_agent_interleaved_positive', () => {
    const root = temp();
    const a = testService({ root, agentId: 'agent_a' });
    a.init();
    a.create({ contentClass: 'distilled', kind: 'event', title: 'a', body: 'a' });
    const b = testService({ root, agentId: 'agent_b' });
    b.init();
    b.create({ contentClass: 'distilled', kind: 'event', title: 'b', body: 'b' });
    const a1 = line('agent_a', 'mem-20261116-000000-abcdef', 'del-m6x0abc-1a2b3c4d', 1);
    const b1 = line('agent_b', 'mem-20261116-000000-bcdef0', 'del-m6x0abd-1a2b3c4e', 1);
    const a2 = line('agent_a', 'mem-20261116-000000-cdef01', 'del-m6x0abe-1a2b3c4f', 2);
    writeFileSync(join(root, 'tombstones.jsonl'), a1 + b1 + a2);
    const out = join(temp(), 'multi.zip');
    const lock = AgentLock.acquire(root);
    try {
      const manifest = createRootBackup({ root, outputPath: out, lock });
      assert.equal(manifest.deletion_ledger.status, 'included');
      if (manifest.deletion_ledger.status === 'included') {
        assert.equal(manifest.deletion_ledger.tombstone_count, 3);
      }
      assert.equal(verifyArchive(readFileSync(out), 'agentmemory-backup').valid, true);
      assert.equal(entries(out).find((e) => e.name === 'snapshot/tombstones.jsonl')!.data.toString('utf8'), a1 + b1 + a2);
    } finally {
      lock.release();
    }
  });

  test('parser_accepts_exact_16_mib_valid_line', () => {
    const base = line().trimEnd();
    const padding = 16 * 1024 * 1024 - Buffer.byteLength(base) - 1;
    const exact = Buffer.from(base + ' '.repeat(padding) + '\n');
    assert.equal(exact.length, 16 * 1024 * 1024);
    const parsed = parseTombstoneLedger(exact);
    assert.equal(parsed.records.length, 1);
  });

  test('export_aborts_on_replace_truncate_corrupt_oversize_between_scans', () => {
    for (const kind of ['truncate', 'corrupt', 'oversize', 'replace'] as const) {
      const root = temp();
      const service = testService({ root, agentId: 'agent_a' });
      service.init();
      service.create({ contentClass: 'distilled', kind: 'event', title: 'card', body: 'body' });
      const ledger = join(root, 'tombstones.jsonl');
      writeFileSync(ledger, line());
      let opens = 0;
      const ops = {
        ...nodeFsOps,
        openRead(path: string) {
          if (path === ledger) {
            opens += 1;
            if (opens === 2) {
              if (kind === 'truncate') writeFileSync(ledger, '');
              else if (kind === 'corrupt') writeFileSync(ledger, '{bad}\n');
              else if (kind === 'oversize') writeFileSync(ledger, Buffer.alloc(16 * 1024 * 1024 + 1));
              else writeFileSync(ledger, line('agent_a', 'mem-20261116-000000-abcdef', 'del-m6x0abd-1a2b3c4e', 2));
            }
          }
          return nodeFsOps.openRead(path);
        },
      };
      assert.throws(
        () => createAgentExport({ root, agentId: 'agent_a', outputPath: join(temp(), 'e.zip'), fsOps: ops }),
        (error: unknown) =>
          error instanceof Error &&
          (error.name === 'IntegrityError' || error.name === 'TombstoneLedgerError'),
        kind,
      );
    }
  });

  test('creator_self_verification_failure_does_not_publish', () => {
    const root = temp();
    const service = testService({ root, agentId: 'agent_a' });
    service.init();
    service.create({ contentClass: 'distilled', kind: 'event', title: 'card', body: 'body' });
    const backupOut = join(temp(), 'backup.zip');
    const lock = AgentLock.acquire(root);
    try {
      assert.throws(
        () =>
          createRootBackup({
            root,
            outputPath: backupOut,
            lock,
            verify: () => ({ valid: false, kind: 'agentmemory-backup', errors: ['forced'], entries: [] }),
          }),
        { name: 'IntegrityError' },
      );
      assert.equal(existsSync(backupOut), false);
    } finally {
      lock.release();
    }
    const exportOut = join(temp(), 'export.zip');
    assert.throws(
      () =>
        createAgentExport({
          root,
          agentId: 'agent_a',
          outputPath: exportOut,
          verify: () => ({ valid: false, kind: 'agentmemory-export', errors: ['forced'], entries: [] }),
        }),
      { name: 'IntegrityError' },
    );
    assert.equal(existsSync(exportOut), false);
  });

  test('parser_rejects_seq_zero_jump_and_true_backwards', () => {
    assert.throws(() => parseTombstoneLedger(Buffer.from(line('agent_a', 'mem-a', 'del-1-00000001', 0))), TombstoneLedgerError);
    assert.throws(
      () =>
        parseTombstoneLedger(
          Buffer.from(line('agent_a', 'mem-a', 'del-1-00000001', 1) + line('agent_a', 'mem-b', 'del-1-00000002', 3)),
        ),
      TombstoneLedgerError,
    );
    assert.throws(
      () =>
        parseTombstoneLedger(
          Buffer.from(line('agent_a', 'mem-a', 'del-1-00000001', 2) + line('agent_a', 'mem-b', 'del-1-00000002', 1)),
        ),
      TombstoneLedgerError,
    );
  });

  test('export_v3_verifier_rejects_each_ledger_field_and_payload_shape', () => {
    const root = temp();
    const service = testService({ root, agentId: 'agent_a' });
    service.init();
    service.create({ contentClass: 'distilled', kind: 'event', title: 'card', body: 'body' });
    writeFileSync(join(root, 'tombstones.jsonl'), line());
    const out = join(temp(), 'e.zip');
    createAgentExport({ root, agentId: 'agent_a', outputPath: out });
    const mutate = (edit: (map: Map<string, Buffer>) => void) => {
      const map = new Map(entries(out).map((e) => [e.name, e.data]));
      edit(map);
      return createZip([...map].map(([name, data]) => ({ name, data })));
    };
    const manifestMutate = (edit: (ledger: Record<string, unknown>) => void) => {
      const map = new Map(entries(out).map((e) => [e.name, e.data]));
      const manifest = JSON.parse(map.get('manifest.json')!.toString('utf8')) as Record<string, unknown>;
      edit(manifest['deletion_ledger'] as Record<string, unknown>);
      map.set('manifest.json', Buffer.from(JSON.stringify(manifest), 'utf8'));
      return createZip([...map].map(([name, data]) => ({ name, data })));
    };
    for (const [field, value] of [
      ['path', 'snapshot/tombstones.jsonl'],
      ['tombstone_count', 2],
      ['bytes', 1],
      ['sha256', '0'.repeat(64)],
      ['ledger_durability', 'bogus'],
    ] as const) {
      assert.equal(verifyArchive(manifestMutate((ledger) => { ledger[field] = value; }), 'agentmemory-export').valid, false, field);
    }
    const missing = mutate((map) => map.delete('tombstones.jsonl'));
    assert.equal(verifyArchive(missing, 'agentmemory-export').valid, false);
    const extraFile = mutate((map) => map.set('extra.json', Buffer.from('{}')));
    assert.equal(verifyArchive(extraFile, 'agentmemory-export').valid, false);
  });

  test('export_v3_accepts_historical_persona_without_workspace', () => {
    const root = temp();
    const service = testService({ root, agentId: 'agent_a' });
    service.init();
    writeFileSync(join(root, 'tombstones.jsonl'), line().replace('"source_persona_id":"main"', '"source_persona_id":"ghost"'));
    const out = join(temp(), 'e.zip');
    const manifest = createAgentExport({ root, agentId: 'agent_a', outputPath: out });
    assert.equal(manifest.deletion_ledger.status, 'included');
    assert.equal(verifyArchive(readFileSync(out), 'agentmemory-export').valid, true);
  });

  test('backup_v3_absent_to_present_and_nonplain_ledger_fail_closed', () => {
    const root = temp();
    const service = testService({ root, agentId: 'agent_a' });
    service.init();
    service.create({ contentClass: 'distilled', kind: 'event', title: 'card', body: 'body' });
    const ledger = join(root, 'tombstones.jsonl');
    let once = false;
    const ops: FsOpsV1b = {
      ...nodeFsOps,
      lstat(path: string) {
        if (path === ledger && !once) {
          once = true;
          const error = Object.assign(new Error('missing'), { code: 'ENOENT' });
          writeFileSync(ledger, line());
          throw error;
        }
        return nodeFsOps.lstat(path);
      },
    };
    const lock = AgentLock.acquire(root);
    try {
      assert.throws(
        () => createRootBackup({ root, outputPath: join(temp(), 'b.zip'), lock, fsOps: ops }),
        { name: 'IntegrityError' },
      );
    } finally {
      lock.release();
    }
    const root2 = temp();
    const service2 = testService({ root: root2, agentId: 'agent_a' });
    service2.init();
    mkdirSync(join(root2, 'tombstones.jsonl'));
    const lock2 = AgentLock.acquire(root2);
    try {
      assert.throws(
        () => createRootBackup({ root: root2, outputPath: join(temp(), 'b2.zip'), lock: lock2 }),
        { name: 'TombstoneLedgerError' },
      );
    } finally {
      lock2.release();
    }
  });

  test('export_detects_true_inode_replacement_between_scans', () => {
    const root = temp();
    const service = testService({ root, agentId: 'agent_a' });
    service.init();
    service.create({ contentClass: 'distilled', kind: 'event', title: 'card', body: 'body' });
    const ledger = join(root, 'tombstones.jsonl');
    writeFileSync(ledger, line());
    const outside = join(temp(), 'new-ledger');
    writeFileSync(outside, line('agent_a', 'mem-20261116-000000-abcdef', 'del-m6x0abd-1a2b3c4e', 2));
    let opens = 0;
    const ops = {
      ...nodeFsOps,
      openRead(path: string) {
        if (path === ledger) {
          opens += 1;
          if (opens === 2) renameSync(outside, ledger);
        }
        return nodeFsOps.openRead(path);
      },
    };
    assert.throws(
      () => createAgentExport({ root, agentId: 'agent_a', outputPath: join(temp(), 'e.zip'), fsOps: ops }),
      (error: unknown) =>
        error instanceof Error && (error.name === 'IntegrityError' || error.name === 'TombstoneLedgerError'),
    );
  });

});

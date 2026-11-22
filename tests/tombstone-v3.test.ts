import assert from 'node:assert/strict';
import {
  appendFileSync,
  existsSync,
  linkSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, describe, test } from 'node:test';
import { AgentLock } from '../src/core/lock.ts';
import { createRootBackup } from '../src/backup/create.ts';
import { createAgentExport } from '../src/backup/export.ts';
import { verifyArchive } from '../src/backup/verify.ts';
import { readStoredZip } from '../src/backup/archive.ts';
import { createZip } from '../src/review/zip.ts';
import { createFaultFsOps, nodeFsOps } from '../src/core/fsops.ts';
import { sha256 } from '../src/core/hash.ts';
import { testService } from '../support/service-fixture.ts';
import { testFsOps } from '../support/fsops-fixture.ts';
import {
  parseTombstoneLedger,
  readTombstoneSource,
  TombstoneLedgerError,
} from '../src/storage/tombstone-ledger.ts';

const dirs: string[] = [];

function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'acm-tombstone-v3-'));
  dirs.push(dir);
  return dir;
}

after(() => {
  for (const dir of dirs) rmSync(dir, { recursive: true, force: true });
});

const FIXTURE =
  '{"format":"agentmemory-tombstone","format_version":1,"agent_id":"agent_a","memory_id":"mem-20261116-000000-abcdef","txid":"del-m6x0abc-1a2b3c4d","deletion_commit_seq":1,"deleted_at":"2026-11-16T00:00:00.000Z","source_sha256":"0000000000000000000000000000000000000000000000000000000000000000","source_bytes":912,"source_persona_id":"main"}\n';

function entriesOf(file: string): Map<string, Buffer> {
  return new Map(readStoredZip(readFileSync(file)).entries.map((entry) => [entry.name, entry.data]));
}

describe('tombstone ledger v3', () => {
  test('canonical_fixture_has_fixed_bytes_and_hash', () => {
    const bytes = Buffer.from(FIXTURE, 'utf8');
    assert.equal(bytes.length, 339);
    const parsed = parseTombstoneLedger(bytes);
    assert.equal(parsed.sha256, '8101218d919a7e38e37219d1ce0f3138d998888c615aaec59a6094c1a039a806');
    assert.equal(parsed.records[0]?.deleted_at, '2026-11-16T00:00:00.000Z');
    assert.equal('tombstone_at' in (parsed.records[0] ?? {}), false);
  });

  test('two_agents_may_interleave_but_each_sequence_is_contiguous', () => {
    const a2 = FIXTURE.replace('"agent_id":"agent_a"', '"agent_id":"agent_b"')
      .replace('"txid":"del-m6x0abc-1a2b3c4d"', '"txid":"del-m6x0abd-1a2b3c4e"')
      .replace('"memory_id":"mem-20261116-000000-abcdef"', '"memory_id":"mem-20261116-000000-bcdef0"')
      .replace('"deletion_commit_seq":1', '"deletion_commit_seq":1');
    const a2b = FIXTURE.replace('"deletion_commit_seq":1', '"deletion_commit_seq":2')
      .replace('"txid":"del-m6x0abc-1a2b3c4d"', '"txid":"del-m6x0abe-1a2b3c4f"')
      .replace('"memory_id":"mem-20261116-000000-abcdef"', '"memory_id":"mem-20261116-000000-cdef01"');
    const parsed = parseTombstoneLedger(Buffer.from(FIXTURE + a2 + a2b, 'utf8'));
    assert.equal(parsed.records.length, 3);
    assert.equal(parsed.records[2]?.deletion_commit_seq, 2);
  });

  test('rejects_truncated_crlf_and_duplicate_txid', () => {
    assert.throws(() => parseTombstoneLedger(Buffer.from(FIXTURE.trimEnd())), TombstoneLedgerError);
    assert.throws(
      () => parseTombstoneLedger(Buffer.from(FIXTURE.replace('\n', '\r\n'))),
      TombstoneLedgerError,
    );
    assert.throws(() => parseTombstoneLedger(Buffer.from(FIXTURE + FIXTURE)), TombstoneLedgerError);
  });

  test('parser_rejects_strict_negative_inputs', () => {
    const bad = [
      Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), Buffer.from(FIXTURE)]),
      Buffer.from(FIXTURE.replace('\n', '\r\n')),
      Buffer.from(FIXTURE.replace('\n', '\n\n')),
      Buffer.from(FIXTURE.trimEnd()),
      Buffer.from([0xff, 0xfe, 0x0a]),
      Buffer.from(FIXTURE.replace('"format":"agentmemory-tombstone"', '"format":"x"')),
      Buffer.from(FIXTURE.replace('"source_bytes":912', '"source_bytes":-1')),
      Buffer.from(FIXTURE.replace('"deleted_at":"2026-11-16T00:00:00.000Z"', '"deleted_at":"not-a-date"')),
      Buffer.from(FIXTURE.replace('"source_sha256":"0000000000000000000000000000000000000000000000000000000000000000"', '"source_sha256":"ABC"')),
      Buffer.from(FIXTURE.replace('"deletion_commit_seq":1', '"deletion_commit_seq":2')),
      Buffer.from(FIXTURE.replace('"txid":"del-m6x0abc-1a2b3c4d"', '"txid":"bad"')),
      Buffer.from(FIXTURE.replace('"format":"agentmemory-tombstone"', '"format":"agentmemory-tombstone","extra":1')),
      Buffer.from(FIXTURE.replace('"agent_id":"agent_a"', '"agent_id":"bad id"')),
      Buffer.from(FIXTURE.replace('"txid":"del-m6x0abc-1a2b3c4d"', '"txid":"del-m6x0abc-1a2b3c4d","txid":"del-m6x0abc-1a2b3c4d"')),
      Buffer.concat([
        Buffer.from(FIXTURE),
        Buffer.from(
          FIXTURE.replace('"deletion_commit_seq":1', '"deletion_commit_seq":2').replace(
            '"txid":"del-m6x0abc-1a2b3c4d"',
            '"txid":"del-m6x0abd-1a2b3c4e"',
          ),
        ),
      ]),
      Buffer.from(FIXTURE.replace('"format_version":1', '"format_version":2')),
      Buffer.from(FIXTURE.replace('"txid":"del-m6x0abc-1a2b3c4d"', '"txid":"del-m6x0abc-1a2b3c4d"').replace('"source_sha256"', '"source_sha2562"')),
    ];
    for (const input of bad) assert.throws(() => parseTombstoneLedger(input), TombstoneLedgerError);
    assert.throws(() => parseTombstoneLedger(Buffer.alloc(16 * 1024 * 1024 + 1)), TombstoneLedgerError);
  });

  test('read_source_absent_does_not_create_the_file', () => {
    const root = tempDir();
    const source = readTombstoneSource(root);
    assert.equal(source.present, false);
    assert.equal(existsSync(join(root, 'tombstones.jsonl')), false);
  });

  test('backup_v3_default_copies_nonempty_root_ledger_and_verifies', () => {
    const root = tempDir();
    const service = testService({ root, agentId: 'agent_a' });
    service.init();
    service.create({ contentClass: 'distilled', kind: 'event', title: 'card', body: 'body' });
    writeFileSync(join(root, 'tombstones.jsonl'), FIXTURE);
    const out = join(tempDir(), 'backup.zip');
    const lock = AgentLock.acquire(root);
    try {
      const manifest = createRootBackup({ root, outputPath: out, lock });
      assert.equal(manifest.format_version, 3);
      assert.equal(manifest.deletion_ledger.status, 'included');
      assert.equal(manifest.deletion_ledger.tombstone_count, 1);
      const entries = entriesOf(out);
      assert.equal(entries.get('snapshot/tombstones.jsonl')!.toString('utf8'), FIXTURE);
      assert.equal(verifyArchive(readFileSync(out), 'agentmemory-backup').valid, true);
    } finally {
      lock.release();
    }
  });

  test('backup_v3_absent_ledger_synthesizes_zero_bytes', () => {
    const root = tempDir();
    const out = join(tempDir(), 'backup.zip');
    const lock = AgentLock.acquire(root);
    try {
      const manifest = createRootBackup({ root, outputPath: out, lock });
      assert.equal(manifest.format_version, 3);
      if (manifest.deletion_ledger.status !== 'included') throw new Error('ledger not included');
      assert.equal(manifest.deletion_ledger.bytes, 0);
      assert.equal(entriesOf(out).get('snapshot/tombstones.jsonl')!.length, 0);
      assert.equal(existsSync(join(root, 'tombstones.jsonl')), false);
    } finally {
      lock.release();
    }
  });

  test('export_v3_filters_source_agent_raw_lines', () => {
    const root = tempDir();
    const service = testService({ root, agentId: 'agent_a' });
    service.init();
    service.create({ contentClass: 'distilled', kind: 'event', title: 'card', body: 'body' });
    writeFileSync(join(root, 'tombstones.jsonl'), FIXTURE);
    const out = join(tempDir(), 'export.zip');
    const manifest = createAgentExport({ root, agentId: 'agent_a', outputPath: out });
    assert.equal(manifest.format_version, 3);
    assert.equal(manifest.deletion_ledger.tombstone_count, 1);
    assert.equal(entriesOf(out).get('tombstones.jsonl')!.toString('utf8'), FIXTURE);
    assert.equal(verifyArchive(readFileSync(out), 'agentmemory-export').valid, true);
  });

  test('export_v3_absent_ledger_has_zero_byte_payload', () => {
    const root = tempDir();
    const service = testService({ root, agentId: 'agent_a' });
    service.init();
    service.create({ contentClass: 'distilled', kind: 'event', title: 'card', body: 'body' });
    const out = join(tempDir(), 'export.zip');
    const manifest = createAgentExport({ root, agentId: 'agent_a', outputPath: out });
    assert.equal(manifest.format_version, 3);
    assert.equal(manifest.deletion_ledger.status, 'included');
    assert.equal(entriesOf(out).get('tombstones.jsonl')!.length, 0);
    assert.equal(verifyArchive(readFileSync(out), 'agentmemory-export').valid, true);
  });

  test('backup_v3_tampered_ledger_count_is_rejected', () => {
    const root = tempDir();
    const service = testService({ root, agentId: 'agent_a' });
    service.init();
    service.create({ contentClass: 'distilled', kind: 'event', title: 'card', body: 'body' });
    writeFileSync(join(root, 'tombstones.jsonl'), FIXTURE);
    const out = join(tempDir(), 'backup.zip');
    const lock = AgentLock.acquire(root);
    try {
      createRootBackup({ root, outputPath: out, lock });
    } finally {
      lock.release();
    }
    const archive = readStoredZip(readFileSync(out));
    const parts = archive.entries.map((entry) => {
      if (entry.name !== 'manifest.json') return { name: entry.name, data: entry.data };
      const manifest = JSON.parse(entry.data.toString('utf8')) as Record<string, unknown>;
      (manifest['deletion_ledger'] as Record<string, unknown>)['tombstone_count'] = 99;
      return { name: entry.name, data: Buffer.from(JSON.stringify(manifest), 'utf8') };
    });
    const tampered = createZip(parts);
    assert.equal(verifyArchive(tampered, 'agentmemory-backup').valid, false);
  });

  test('backup_final_ledger_recheck_uses_injected_fsops', () => {
    const root = tempDir();
    writeFileSync(join(root, 'tombstones.jsonl'), FIXTURE);
    const out = join(tempDir(), 'backup.zip');
    const ops = createFaultFsOps(testFsOps, [{ op: 'openRead', at: 2 }]);
    const lock = AgentLock.acquire(root);
    try {
      assert.throws(
        () => createRootBackup({ root, outputPath: out, lock, fsOps: ops }),
        { code: 'EIO' },
      );
      assert.equal(existsSync(out), false);
    } finally {
      lock.release();
    }
  });

  test('export_aborts_when_other_agent_appends_between_scans', () => {
    const root = tempDir();
    const service = testService({ root, agentId: 'agent_a' });
    service.init();
    service.create({ contentClass: 'distilled', kind: 'event', title: 'card', body: 'body' });
    const ledger = join(root, 'tombstones.jsonl');
    writeFileSync(ledger, FIXTURE);
    const other =
      '{"format":"agentmemory-tombstone","format_version":1,"agent_id":"agent_b","memory_id":"mem-20261116-000000-bcdef0","txid":"del-m6x0abd-1a2b3c4e","deletion_commit_seq":1,"deleted_at":"2026-11-16T00:00:00.000Z","source_sha256":"0000000000000000000000000000000000000000000000000000000000000000","source_bytes":912,"source_persona_id":null}\n';
    let opens = 0;
    const ops = {
      ...nodeFsOps,
      openRead(path: string) {
        if (path === ledger) {
          opens += 1;
          if (opens === 2) appendFileSync(ledger, other);
        }
        return nodeFsOps.openRead(path);
      },
    };
    assert.throws(
      () => createAgentExport({ root, agentId: 'agent_a', outputPath: join(tempDir(), 'out.zip'), fsOps: ops }),
      (error: unknown) =>
        error instanceof Error &&
        (error.name === 'IntegrityError' || error.name === 'TombstoneLedgerError'),
    );
  });

  test('reader_rejects_append_after_read_before_final_lstat', () => {
    const root = tempDir();
    const ledger = join(root, 'tombstones.jsonl');
    writeFileSync(ledger, FIXTURE);
    const ops = {
      ...nodeFsOps,
      readAll(fd: number) {
        const bytes = nodeFsOps.readAll(fd);
        appendFileSync(ledger, ' ');
        return bytes;
      },
    };
    assert.throws(() => readTombstoneSource(root, ops), TombstoneLedgerError);
  });

  test('backup_v3_verifier_rejects_each_ledger_metadata_field', () => {
    const root = tempDir();
    const service = testService({ root, agentId: 'agent_a' });
    service.init();
    service.create({ contentClass: 'distilled', kind: 'event', title: 'card', body: 'body' });
    writeFileSync(join(root, 'tombstones.jsonl'), FIXTURE);
    const out = join(tempDir(), 'backup.zip');
    const lock = AgentLock.acquire(root);
    try {
      createRootBackup({ root, outputPath: out, lock });
    } finally {
      lock.release();
    }
    const archive = readStoredZip(readFileSync(out));
    const mutate = (field: string, value: unknown) =>
      createZip(
        archive.entries.map((entry) => {
          if (entry.name !== 'manifest.json') return { name: entry.name, data: entry.data };
          const manifest = JSON.parse(entry.data.toString('utf8')) as Record<string, unknown>;
          const ledger = manifest['deletion_ledger'] as Record<string, unknown>;
          ledger[field] = value;
          return { name: entry.name, data: Buffer.from(JSON.stringify(manifest), 'utf8') };
        }),
      );
    assert.equal(verifyArchive(mutate('path', 'tombstones.jsonl'), 'agentmemory-backup').valid, false);
    assert.equal(verifyArchive(mutate('bytes', 0), 'agentmemory-backup').valid, false);
    assert.equal(verifyArchive(mutate('sha256', '0'.repeat(64)), 'agentmemory-backup').valid, false);
    assert.equal(verifyArchive(mutate('ledger_durability', 'bogus'), 'agentmemory-backup').valid, false);
  });

  test('export_v3_verifier_rejects_other_agent_tombstone', () => {
    const root = tempDir();
    const service = testService({ root, agentId: 'agent_a' });
    service.init();
    service.create({ contentClass: 'distilled', kind: 'event', title: 'card', body: 'body' });
    writeFileSync(join(root, 'tombstones.jsonl'), FIXTURE);
    const out = join(tempDir(), 'export.zip');
    createAgentExport({ root, agentId: 'agent_a', outputPath: out });
    const other = Buffer.from(
      FIXTURE.replace('"agent_id":"agent_a"', '"agent_id":"agent_b"').replace(
        '"txid":"del-m6x0abc-1a2b3c4d"',
        '"txid":"del-m6x0abd-1a2b3c4e"',
      ),
      'utf8',
    );
    const archive = readStoredZip(readFileSync(out));
    const parts = archive.entries.map((entry) => {
      if (entry.name === 'tombstones.jsonl') return { name: entry.name, data: other };
      if (entry.name !== 'manifest.json') return { name: entry.name, data: entry.data };
      const manifest = JSON.parse(entry.data.toString('utf8')) as Record<string, unknown>;
      const ledger = manifest['deletion_ledger'] as Record<string, unknown>;
      ledger['bytes'] = other.length;
      ledger['sha256'] = sha256(other);
      for (const file of manifest['files'] as Array<Record<string, unknown>>) {
        if (file['path'] === 'tombstones.jsonl') {
          file['bytes'] = other.length;
          file['sha256'] = sha256(other);
        }
      }
      return { name: entry.name, data: Buffer.from(JSON.stringify(manifest), 'utf8') };
    });
    assert.equal(verifyArchive(createZip(parts), 'agentmemory-export').valid, false);
  });

  test('export_v3_zero_memory_agent_can_carry_full_history', () => {
    const root = tempDir();
    const service = testService({ root, agentId: 'agent_a' });
    service.init();
    writeFileSync(join(root, 'tombstones.jsonl'), FIXTURE);
    const out = join(tempDir(), 'export.zip');
    const manifest = createAgentExport({ root, agentId: 'agent_a', outputPath: out });
    assert.equal(manifest.memory_count, 0);
    assert.equal(manifest.deletion_ledger.status, 'included');
    assert.equal(entriesOf(out).get('tombstones.jsonl')!.toString('utf8'), FIXTURE);
    assert.equal(verifyArchive(readFileSync(out), 'agentmemory-export').valid, true);
  });

  test('backup_output_cannot_overwrite_root_tombstone_ledger', () => {
    const root = tempDir();
    const lock = AgentLock.acquire(root);
    try {
      assert.throws(
        () => createRootBackup({ root, outputPath: join(root, 'tombstones.jsonl'), lock }),
        { name: 'ValidationError' },
      );
      assert.equal(existsSync(join(root, 'tombstones.jsonl')), false);
    } finally {
      lock.release();
    }
  });

  test('v2_verifier_rejects_v3_ledger_fields', () => {
    const root = tempDir();
    const service = testService({ root, agentId: 'agent_a' });
    service.init();
    service.create({ contentClass: 'distilled', kind: 'event', title: 'card', body: 'body' });
    const out = join(tempDir(), 'backup.zip');
    const lock = AgentLock.acquire(root);
    try {
      createRootBackup({ root, outputPath: out, lock, formatVersion: 2 });
    } finally {
      lock.release();
    }
    const archive = readStoredZip(readFileSync(out));
    const parts = archive.entries.map((entry) => {
      if (entry.name !== 'manifest.json') return { name: entry.name, data: entry.data };
      const manifest = JSON.parse(entry.data.toString('utf8')) as Record<string, unknown>;
      const ledger = manifest['deletion_ledger'] as Record<string, unknown>;
      ledger['path'] = 'snapshot/tombstones.jsonl';
      ledger['bytes'] = 0;
      ledger['sha256'] = '0000000000000000000000000000000000000000000000000000000000000000';
      ledger['ledger_durability'] = 'dir_sync';
      return { name: entry.name, data: Buffer.from(JSON.stringify(manifest), 'utf8') };
    });
    assert.equal(verifyArchive(createZip(parts), 'agentmemory-backup').valid, false);
  });

  test('source_reader_rejects_hardlink_created_after_initial_lstat', () => {
    const root = tempDir();
    const ledger = join(root, 'tombstones.jsonl');
    writeFileSync(ledger, FIXTURE);
    const alias = join(root, 'alias.jsonl');
    let added = false;
    const ops = {
      ...nodeFsOps,
      lstat(path: string) {
        const stat = nodeFsOps.lstat(path);
        if (!added && path === ledger) {
          added = true;
          linkSync(ledger, alias);
        }
        return stat;
      },
    };
    assert.throws(() => readTombstoneSource(root, ops), TombstoneLedgerError);
  });

  test('v2_creators_refuse_nonempty_history', () => {
    const root = tempDir();
    const service = testService({ root, agentId: 'agent_a' });
    service.init();
    service.create({ contentClass: 'distilled', kind: 'event', title: 'card', body: 'body' });
    writeFileSync(join(root, 'tombstones.jsonl'), FIXTURE);
    const lock = AgentLock.acquire(root);
    try {
      assert.throws(
        () =>
          createRootBackup({
            root,
            outputPath: join(tempDir(), 'backup.zip'),
            lock,
            formatVersion: 2,
          }),
        { name: 'IntegrityError' },
      );
    } finally {
      lock.release();
    }
    assert.throws(
      () =>
        createAgentExport({
          root,
          agentId: 'agent_a',
          outputPath: join(tempDir(), 'export.zip'),
          formatVersion: 2,
        }),
      { name: 'IntegrityError' },
    );
  });
});

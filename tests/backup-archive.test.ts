import assert from 'node:assert/strict';
import { deflateRawSync } from 'node:zlib';
import { describe, test } from 'node:test';
import { sha256 } from '../src/core/hash.ts';
import { createZip } from '../src/review/zip.ts';
import { ARCHIVE_LIMITS } from '../src/backup/archive.ts';
import { verifyArchive } from '../src/backup/verify.ts';
import type { ArchiveFileRecord, BackupManifest } from '../src/backup/verify.ts';

interface Payload {
  name: string;
  data: Buffer;
}

function payloads(): Payload[] {
  return [
    { name: 'snapshot/agents/agent_a/memories/mem-1.md', data: Buffer.from('card one', 'utf8') },
    { name: 'snapshot/agents/agent_b/memories/mem-2.md', data: Buffer.from('card two', 'utf8') },
    { name: 'snapshot/policy/policy.json', data: Buffer.from('{"version":1}', 'utf8') },
  ];
}

function records(items: Payload[]): ArchiveFileRecord[] {
  return items.map((item) => ({
    path: item.name,
    bytes: item.data.length,
    sha256: sha256(item.data),
  }));
}

function manifest(files: ArchiveFileRecord[]): BackupManifest {
  return {
    format: 'agentmemory-backup',
    format_version: 1,
    created_at: '2026-11-02T00:00:00.000Z',
    snapshot_scope: 'memory_root',
    snapshot_mode: 'exclusive_root_lock',
    agents: [{ agent_id: 'agent_a', memory_count: 1, legacy_count: 0, v1_count: 1 }],
    files,
    indexes: 'omitted_rebuild_on_restore',
    runtime_lock: 'omitted',
    policy: { included: true, restore_requires_explicit_opt_in: true },
    deletion_ledger: { status: 'unavailable_in_1a', complete: false, tombstone_count: 0 },
    attachments: 'not_supported_in_1a',
  };
}

function zipOf(payload: Payload[], overrides: Partial<BackupManifest> = {}): Buffer {
  const files = records(payload);
  const text = JSON.stringify({ ...manifest(files), ...overrides });
  return createZip([
    { name: 'manifest.json', data: Buffer.from(text, 'utf8') },
    ...payload.map((item) => ({ name: item.name, data: item.data })),
  ]);
}

/** Hand-rolled writer so tests can build archives our writer refuses to create. */
function rawZip(
  entries: Array<{ name: string; data: Buffer; method?: number; flags?: number }>,
  options: { zip64?: boolean } = {},
): Buffer {
  const locals: Buffer[] = [];
  const centrals: Buffer[] = [];
  let offset = 0;

  for (const entry of entries) {
    const name = Buffer.from(entry.name, 'utf8');
    const method = entry.method ?? 0;
    const flags = entry.flags ?? 0x0800;
    const stored = method === 0 ? entry.data : deflateRawSync(entry.data);
    const crc = crc32(entry.data);
    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4);
    local.writeUInt16LE(flags, 6);
    local.writeUInt16LE(method, 8);
    local.writeUInt32LE(crc, 14);
    local.writeUInt32LE(stored.length, 18);
    local.writeUInt32LE(entry.data.length, 22);
    local.writeUInt16LE(name.length, 26);
    locals.push(local, name, stored);

    const central = Buffer.alloc(46);
    central.writeUInt32LE(0x02014b50, 0);
    central.writeUInt16LE(20, 4);
    central.writeUInt16LE(20, 6);
    central.writeUInt16LE(flags, 8);
    central.writeUInt16LE(method, 10);
    central.writeUInt32LE(crc, 16);
    central.writeUInt32LE(stored.length, 20);
    central.writeUInt32LE(entry.data.length, 24);
    central.writeUInt16LE(name.length, 28);
    central.writeUInt32LE(0, 38);
    central.writeUInt32LE(offset, 42);
    centrals.push(central, name);

    offset += 30 + name.length + stored.length;
  }

  const centralBuffer = Buffer.concat(centrals);
  const prefix: Buffer[] = [];
  if (options.zip64) {
    const locator = Buffer.alloc(20);
    locator.writeUInt32LE(0x07064b50, 0);
    prefix.push(locator);
  }
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0);
  end.writeUInt16LE(entries.length, 8);
  end.writeUInt16LE(entries.length, 10);
  end.writeUInt32LE(centralBuffer.length, 12);
  end.writeUInt32LE(offset, 16);
  return Buffer.concat([...locals, centralBuffer, ...prefix, end]);
}

// Small local CRC so the test builder does not depend on private helpers.
function crc32(data: Buffer): number {
  let crc = 0xffffffff;
  for (const byte of data) {
    crc ^= byte;
    for (let k = 0; k < 8; k += 1) {
      crc = crc & 1 ? 0xedb88320 ^ (crc >>> 1) : crc >>> 1;
    }
  }
  return (crc ^ 0xffffffff) >>> 0;
}

describe('backup archive verification', () => {
  test('archive_verify_accepts_our_stored_zip_format', () => {
    const report = verifyArchive(zipOf(payloads()), 'agentmemory-backup');
    assert.equal(report.valid, true, report.errors.join('; '));
    assert.deepEqual(report.entries.sort(), ['manifest.json', ...payloads().map((p) => p.name)].sort());
  });

  test('archive_verify_rejects_missing_manifest', () => {
    const items = payloads();
    const zip = createZip(items.map((item) => ({ name: item.name, data: item.data })));
    const report = verifyArchive(zip, 'agentmemory-backup');
    assert.equal(report.valid, false);
    assert.match(report.errors.join(' '), /no manifest/);
  });

  test('archive_verify_rejects_manifest_hash_mismatch', () => {
    const items = payloads();
    const files = records(items);
    files[0]!.sha256 = '0'.repeat(64);
    const report = verifyArchive(zipOf(items, { files }), 'agentmemory-backup');
    assert.equal(report.valid, false);
    assert.match(report.errors.join(' '), /sha256 mismatch/);
  });

  test('archive_verify_reports_missing_or_extra_payload_files', () => {
    const items = payloads();
    const files = records(items).slice(0, 2);
    const report = verifyArchive(zipOf(items, { files }), 'agentmemory-backup');
    assert.equal(report.valid, false);
    assert.match(report.errors.join(' '), /not listed in manifest/);
  });

  test('archive_verify_rejects_deflate_entry', () => {
    const zip = rawZip([{ name: 'a.txt', data: Buffer.from('hello'), method: 8 }]);
    const report = verifyArchive(zip, 'agentmemory-backup');
    assert.equal(report.valid, false);
    assert.match(report.errors.join(' '), /compression method/);
  });

  test('archive_verify_rejects_encrypted_entry', () => {
    const zip = rawZip([{ name: 'a.txt', data: Buffer.from('hello'), flags: 0x0801 }]);
    const report = verifyArchive(zip, 'agentmemory-backup');
    assert.equal(report.valid, false);
    assert.match(report.errors.join(' '), /encrypted/);
  });

  test('archive_verify_rejects_zip64_archive', () => {
    const zip = rawZip([{ name: 'a.txt', data: Buffer.from('x') }], { zip64: true });
    const report = verifyArchive(zip, 'agentmemory-backup');
    assert.equal(report.valid, false);
    assert.match(report.errors.join(' '), /ZIP64/);
  });

  test('archive_verify_rejects_path_traversal_absolute_path_and_backslash', () => {
    for (const name of ['../escape', '/absolute', 'a\\b', 'a//b', 'C:/x']) {
      const zip = rawZip([{ name, data: Buffer.from('x') }]);
      const report = verifyArchive(zip, 'agentmemory-backup');
      assert.equal(report.valid, false, name);
    }
  });

  test('archive_verify_rejects_duplicate_and_case_collision_paths', () => {
    const duplicate = rawZip([
      { name: 'same.md', data: Buffer.from('a') },
      { name: 'same.md', data: Buffer.from('b') },
    ]);
    assert.match(verifyArchive(duplicate, 'agentmemory-backup').errors.join(' '), /duplicate/);

    const collision = rawZip([
      { name: 'Card.md', data: Buffer.from('a') },
      { name: 'card.md', data: Buffer.from('b') },
    ]);
    assert.match(
      verifyArchive(collision, 'agentmemory-backup').errors.join(' '),
      /case-colliding/,
    );
  });

  test('archive_verify_rejects_entry_count_and_size_limit_exceeded', () => {
    const items = payloads();
    const zip = zipOf(items);
    const countReport = verifyArchive(zip, 'agentmemory-backup', {
      ...ARCHIVE_LIMITS,
      maxEntries: 1,
    });
    assert.equal(countReport.valid, false);
    assert.match(countReport.errors.join(' '), /exceeds the limit/);

    const sizeReport = verifyArchive(zip, 'agentmemory-backup', {
      ...ARCHIVE_LIMITS,
      maxEntryBytes: 4,
    });
    assert.equal(sizeReport.valid, false);
    assert.match(sizeReport.errors.join(' '), /per-entry size limit/);
  });

  test('archive_verify_rejects_corrupt_crc', () => {
    const items = payloads();
    const zip = zipOf(items);
    const dataOffset = zip.indexOf(Buffer.from(items[0]!.data));
    assert.ok(dataOffset > 0);
    zip[dataOffset] = 0x00;
    const report = verifyArchive(zip, 'agentmemory-backup');
    assert.equal(report.valid, false);
    assert.match(report.errors.join(' '), /CRC mismatch/);
  });

  test('archive_verify_rejects_manifest_claiming_complete_deletion_ledger', () => {
    const report = verifyArchive(
      zipOf(payloads(), {
        deletion_ledger: { status: 'unavailable_in_1a', complete: false, tombstone_count: 0 },
        // JSON.parse cannot express `complete: true` through the type, so build raw below.
      }),
      'agentmemory-backup',
    );
    assert.equal(report.valid, true);

    const items = payloads();
    const raw = JSON.parse(
      JSON.stringify({ ...manifest(records(items)), deletion_ledger: { status: 'unavailable_in_1a', complete: true, tombstone_count: 0 } }),
    );
    const zip = createZip([
      { name: 'manifest.json', data: Buffer.from(JSON.stringify(raw), 'utf8') },
      ...items.map((item) => ({ name: item.name, data: item.data })),
    ]);
    const bad = verifyArchive(zip, 'agentmemory-backup');
    assert.equal(bad.valid, false);
    assert.match(bad.errors.join(' '), /complete must be false/);
  });
});
